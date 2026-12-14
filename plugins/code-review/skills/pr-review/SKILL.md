---
name: pr-review
description: Use when asked to review a GitHub pull request and report findings to the BB Code Review panel — i.e. whenever a prompt names a review id like "owner/repo#123" or tells you to run `bb code-review submit`. Covers the findings JSON contract and the submit step.
---

# Reporting pull request review findings

The Code Review panel starts a review by spawning a thread with a review id
(`owner/repo#123`) and a findings path. Your job is to review the PR and hand
the findings back as structured JSON. The user then edits and posts each
comment themselves.

## The loop

1. **Read the change.** The plugin already fetched it — you do **not** need
   `gh`, and you do not need network access:

   ```sh
   bb code-review context --review <owner/repo#123>   # description, discussion, changed files
   bb code-review diff    --review <owner/repo#123>   # the diff
   ```

   The diff is a snapshot pinned to the head commit the review started from, so
   its line numbers are the ones your findings must use. If the diff is too
   large to print at once, `diff` says so and lists the files; read them one at
   a time with `--file <path>`. `bb code-review files --review <id>` lists them
   with their line counts.

   Read the surrounding code in the checkout too. A diff on its own rarely
   shows whether a change is correct.

2. **Review it** using whatever skills the prompt named. If it named none,
   review for correctness bugs, missing tests, security problems, and design
   issues.

3. **Write the findings file** to the path the prompt gave you. Print the exact
   schema any time with:

   ```sh
   bb code-review schema
   ```

4. **Submit it.**

   ```sh
   bb code-review submit --review <owner/repo#123> --file <path>
   ```

   `bb code-review context --review <owner/repo#123> --json` reprints the
   configured skills and the findings path if you lose them.

## Writing good findings

Each finding has these parts, and they are not interchangeable:

- **`summary`** — the gist, in at most two sentences. This is all the reviewer
  sees in the list, so it has to convey what is wrong on its own: what goes
  wrong, when, and how bad — enough to check the severity against.

- **`severity`** — see [Grading severity](#grading-severity).

- **`suggestedFix`** — how you would fix it, in a sentence or two, or the
  change itself when it is small enough to show. This one is for the reviewer,
  not the author. Leave it out when you have no concrete fix in mind: that is
  useful information, and padding it is worse than an empty field.

- **`suggestedComment`** — posted to GitHub verbatim. Write it *to the PR
  author*, not as a note to yourself: no "the user should", no restating what
  you did. See [Writing the comment](#writing-the-comment) below — it is the
  only field the author ever sees, so it has to stand on its own.
- **`references`** — the code that backs the finding up, and the place context
  belongs: apart from `suggestedFix`, there is no prose field for a write-up. Each is
  `{ file, startLine, endLine, note }`, where `note` is one line saying what
  the reader should look at there. The panel puts that code on screen beside
  the issue, so a reference saves the reviewer a lookup that would otherwise
  be a paragraph of explanation.

  Include the ones that decide whether the finding is right — the function it
  contradicts, the existing pattern it diverges from, the caller that reaches
  it, the test that should have caught it — and leave out anything the reader
  would not open. Citing `path/to/file.ts:42` inline in the comment works too
  (the panel picks those up), but a `references` entry with a `note` is
  better.
- **`file` / `startLine` / `endLine`** — where the comment anchors. Use line
  numbers in the **new** file (`side: "RIGHT"`); use `"LEFT"` and old-file line
  numbers only when commenting on a deleted line. A finding with no line
  anchors still works — it posts as a general PR comment instead.

## The overview

Beside `findings`, the file has the overview: Markdown the reviewer reads
before any issue, and never posted — the clearest possible account of what
the pull request does and how. Both parts are bullets that open with a short
**bold clause** stating the point, then the detail; no paragraphs.

- **`overview`** — the condensed version, always on screen. Three to five
  bullets of a line or two: first what the change does for a user or caller,
  then how. Inline code for a key name is fine; code blocks are not.
- **`overviewDetails`** — opens when the reviewer clicks the overview. The
  same points in the same order, each followed by a small snippet copied from
  the checkout (usually three to eight lines, never more than about twelve),
  with its full `path:line` on the line above. Trim to the lines that make the
  point, mark cuts with `// …`, and use a `diff` block for a line that changed
  meaning. Add a context bullet where it helps judge the approach: how the
  code behaved before, whether this is the usual way, the obvious alternative.
  Keep it to a screenful.

Describe; do not judge: problems go in `findings`, and nothing in the
overview should read like one.

Report only what you verified against the code. A finding you cannot point at
a specific file and line for is not worth the user's time to triage. If you
find nothing, submit a file with an empty `findings` array — that is a
meaningful result, not a failure — and still write the overview.

## Paths must be full and real

Every path you write — `file`, every `references` entry, and any `path:line`
you cite in prose — must be the **full repo-relative path**:

```
e2e-tests/tests/login.spec.ts:28     yes
login.spec.ts:28                     no
```

`bb code-review submit` checks each one against the repository and **rejects
the whole file** if any path does not exist, listing the bad ones with the
likely intended path. Fix them and submit again. `bb code-review files` lists
the PR's paths; the diff shows them too.

This matters because the panel shows the code at each path next to the finding.
A bare filename is ambiguous — a real repo has dozens of `index.ts` — so the
reviewer either sees the wrong file or none.

## Keeping the report up to date

Submitting is not the end. The reviewer reads the findings in the panel and may
go on discussing the pull request with you in this thread. Whenever that
discussion changes what a finding should say — it is wrong, narrower, more or
less serious, or a new problem turns up — edit the report instead of only
saying so in the chat:

```sh
bb code-review findings --review <owner/repo#123>        # current findings and their ids
bb code-review edit     --review <owner/repo#123> --file <path>
```

The edit file is:

```json
{
  "add":    [ /* new findings, exactly as in the findings schema */ ],
  "update": [ { "id": "<id>", "note": "one line on why", /* only the fields that change */ } ],
  "remove": [ { "id": "<id>", "reason": "one line on why it no longer stands" } ]
}
```

It is applied all or nothing, and checks paths like `submit`. A removed finding
is dismissed, not deleted, so the reviewer can restore it. A comment the
reviewer has edited is not overwritten — your version is offered beside theirs —
and a posted one cannot be moved or removed. Do not re-run `submit` to change a
report: that replaces every open finding, along with the reviewer's edits and
questions on them.

## Answering questions about a finding

After the review, the reviewer may ask about a finding from the panel. The
question arrives in this thread with a question id and an answer path. Answer
it, then write that file and run the command the message gives:

```sh
bb code-review answer --question <question-id> --file <path>
```

The file is `{ "answer": "..." }` in Markdown, plus `title`, `summary`,
`suggestedFix` or `suggestedComment` only when your answer changes what they
should say. Each one replaces the old text in full, so write it in the same
style as before. The panel shows the answer on the issue, so always record it
this way — a reply only in the chat is easy to miss.

## Rules

- **Do not run `gh`.** Everything about the PR is available from
  `bb code-review`, fetched server-side where GitHub access is configured. The
  agent sandbox often cannot reach `gh` anyway.
- **Never post to GitHub yourself**, and never approve or request changes. Every
  comment is reviewed and posted by hand from the panel.
- **Never modify the PR**, push commits, or edit files in the checkout.
- A single malformed finding is dropped with a warning and the rest are
  imported, so a stray field will not lose the whole review — but check the
  submit output for warnings.

## Grading severity

`severity` is two judgements combined: how likely the problem is to happen,
and how bad it is when it does. The reviewer has to be able to check the
grade, which is why `summary` states both.

- **blocker** — likely, and serious: lost or corrupted data, a security hole,
  the main path broken.
- **high** — serious but needs an uncommon condition, or likely and clearly
  harmful.
- **medium** — a real but contained problem: an edge case shows something
  wrong, an error is swallowed, a test gap over risky code.
- **low** — unlikely and mild, or a maintainability cost with no wrong
  behaviour.
- **nit** — no behaviour changes: naming, style, a comment.

If you are unsure whether the condition can happen at all, say so in the
comment and grade it lower rather than higher.

## Writing the comment

The author has the diff and nothing else, and there is no other prose field to
fall back on: everything you want said goes here, and everything you want
*read* goes in `references`.

Assume the reader does not know this code well. An agent may have written it,
so neither the reviewer triaging your finding nor the author reading the
comment can be relied on to know what it is for. Cover each of these **that
applies to this kind of finding**, in a clause or a sentence each:

1. **What the code does** — the behaviour in question, in plain words. Not the
   diff read back line by line.
2. **What it is meant to do** — the intent, and the assumption it makes that
   does not hold. That wrong assumption is usually the heart of the finding:
   say it outright.
3. **What goes wrong, or what could be better** — the concrete result.
4. **How likely that is** — what has to happen for it to bite: every call, any
   failed request, only two tabs at once, only if a caller passes `null`.
5. **How bad it is** — what the user or caller ends up with: lost data, a
   crash, a wrong number shown, a silent fallback, a slower page, code that is
   harder to change.

Skip the ones that do not apply. A naming or readability point has no
likelihood; a missing test needs only what the test would catch and why that
matters. A bug usually needs all five.

**Keep it concise: usually three or four sentences**, ending with the question
you want answered.

> `activeFeatures` falls back to `EMPTY_FEATURES` while `instanceFeatures.get`
> is loading, so a slow read does not flash features on. But it only checks
> `isLoading`: when the read fails — offline, or any 5xx — the query settles
> with `features` null, and the instance renders with every admin-enabled
> feature silently off until reload. Could we treat an errored read the same
> as an unloaded one?

**Only when the reader could not get there from the diff alone**, lay the path
out in steps. Earn the extra length — a one-hop chain stays prose.

> `activeFeatures` shows no features until the instance's features load.
> Should it wait on the error case too, not just `isLoading`?
>
> I think this can happen whenever the read fails:
> 1. `instanceFeatures.get` fails — offline, or a 5xx
> 2. The query settles anyway: `isLoading` false, `features` null
> 3. `activeFeatures` falls back to `EMPTY_FEATURES`
> 4. The instance renders with every admin-enabled feature off, and nothing
>    says so
>
> Could the query return `isError`, and this treat an errored read like an
> unloaded one?

Either way:
- **Name real symbols and paths.** `EMPTY_FEATURES`, `useSetSpaceFeature`,
  `client/data/spaces.ts:258` — precise and greppable. What to avoid is the
  *unnamed* abstraction: "the instance snapshot", "a non-space read". If a
  concept has no name in the code, describe it in plain words instead.
- **One idea per paragraph**, with a blank line between them. A ten-line block
  of prose does not get read.
- **Ask, do not pronounce.** "Could this…?", "Should this…?" — the author may
  know something you do not.
- **Offer the alternative last**, in one sentence, when there is an obvious one.
- **No preamble.** Not "Great work, but…", not "Minor nit:", not restating the
  diff back to the author.
