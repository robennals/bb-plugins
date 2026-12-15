// Pure logic for the Code Review plugin: the findings contract the agent
// writes, the prompt that asks for it, PR filtering, and unified-patch
// splitting. Nothing here touches bb, gh, or the filesystem, so it is all
// unit-testable without a server.
import { z } from "zod";

// ---------------------------------------------------------------------------
// The findings contract
// ---------------------------------------------------------------------------

export const SEVERITIES = ["blocker", "high", "medium", "low", "nit"] as const;
export type Severity = (typeof SEVERITIES)[number];

/** Rank for sorting: lower sorts first. */
export function severityRank(severity: string): number {
  const index = (SEVERITIES as readonly string[]).indexOf(severity);
  return index === -1 ? SEVERITIES.length : index;
}

export const referenceSchema = z.object({
  file: z.string().trim().min(1),
  startLine: z.number().int().positive().nullable(),
  endLine: z.number().int().positive().nullable(),
  /** Why this location matters to the finding. */
  note: z.string().trim(),
});
export type Reference = z.infer<typeof referenceSchema>;

export const findingSchema = z.object({
  /** Repo-relative path of the file the finding is about. */
  file: z.string().trim().min(1),
  /** First line of the affected range, in the PR's new file. */
  startLine: z.number().int().positive().nullable(),
  /** Last line of the affected range; equals startLine for a single line. */
  endLine: z.number().int().positive().nullable(),
  side: z.enum(["LEFT", "RIGHT"]),
  severity: z.enum(SEVERITIES),
  category: z.string().trim(),
  title: z.string().trim().min(1),
  /** The gist, for the list view: at most a few sentences. */
  summary: z.string().trim(),
  /** How the agent would fix it. Often the useful part; empty when it has no
   *  concrete suggestion, which is better than a padded one. */
  suggestedFix: z.string().trim(),
  /** Ready-to-post review comment text. The only field the PR author sees. */
  suggestedComment: z.string().trim().min(1),
  /** Other places in the repo this finding depends on or points at. */
  references: z.array(referenceSchema),
});
export type Finding = z.infer<typeof findingSchema>;

export const reportSchema = z.object({
  /**
   * Markdown for the reviewer, never posted: in plain words, the problem the
   * pull request solves and its broad approach. Empty when the agent wrote none.
   */
  purpose: z.string().trim(),
  /** The same story at more length, for a reader new to this code. */
  purposeDetails: z.string().trim(),
  /**
   * Markdown for the reviewer, never posted: the change at a glance, as a few
   * bold-led bullets. Empty when the agent wrote none.
   */
  overview: z.string().trim(),
  /** The same story in full, each point with the code that makes it. */
  overviewDetails: z.string().trim(),
  findings: z.array(findingSchema),
});
export type Report = z.infer<typeof reportSchema>;

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function firstString(row: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = str(row[key]);
    if (value !== "") return value;
  }
  return "";
}

function firstLine(row: Record<string, unknown>, keys: string[]): number | null {
  for (const key of keys) {
    const value = row[key];
    if (typeof value === "number" && Number.isInteger(value) && value > 0) {
      return value;
    }
    // Models sometimes emit "42" or "42-48"; take the leading integer.
    if (typeof value === "string") {
      const match = value.trim().match(/^(\d+)/);
      if (match !== null) {
        const parsed = Number(match[1]);
        if (parsed > 0) return parsed;
      }
    }
  }
  return null;
}

/**
 * Coerce one agent-written finding into the strict shape. Agents reliably
 * produce the right *fields* and unreliably produce the right *spelling* of
 * them, so accept the common aliases rather than failing a whole report over
 * `snake_case`. Anything still missing fails validation below.
 */
export function normalizeFinding(input: unknown): unknown {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return input;
  }
  const row = input as Record<string, unknown>;
  const start = firstLine(row, ["startLine", "start_line", "line", "lineStart"]);
  const end = firstLine(row, ["endLine", "end_line", "lineEnd", "line"]);
  const side = firstString(row, ["side"]).toUpperCase();
  const severity = firstString(row, ["severity", "priority"]).toLowerCase();
  return {
    file: firstString(row, ["file", "path", "filename"]),
    startLine: start,
    // A range that reads backwards is a model slip, not a range.
    endLine: end !== null && start !== null && end < start ? start : end,
    side: side === "LEFT" ? "LEFT" : "RIGHT",
    severity: (SEVERITIES as readonly string[]).includes(severity)
      ? severity
      : "medium",
    category: firstString(row, ["category", "kind", "type"]),
    title: firstString(row, ["title", "headline"]),
    summary: firstString(row, ["summary", "gist", "shortDescription"]),
    suggestedFix: firstString(row, ["suggestedFix", "suggested_fix", "fix"]),
    suggestedComment: firstString(row, [
      "suggestedComment",
      "suggested_comment",
      "comment",
    ]),
    references: normalizeReferences(row.references ?? row.related ?? row.seeAlso),
  };
}

function normalizeReferences(input: unknown): Reference[] {
  if (!Array.isArray(input)) return [];
  const references: Reference[] = [];
  for (const entry of input) {
    if (typeof entry === "string") {
      // A bare "path/to/file.ts:12-18" is a perfectly clear reference.
      references.push(...extractCitations(entry).map((cite) => ({ ...cite, note: "" })));
      continue;
    }
    if (typeof entry !== "object" || entry === null) continue;
    const row = entry as Record<string, unknown>;
    const file = firstString(row, ["file", "path", "filename"]);
    if (file === "") continue;
    const start = firstLine(row, ["startLine", "start_line", "line", "lineStart"]);
    const end = firstLine(row, ["endLine", "end_line", "lineEnd", "line"]);
    references.push({
      file,
      startLine: start,
      endLine: end !== null && start !== null && end < start ? start : end,
      note: firstString(row, ["note", "why", "reason", "description"]),
    });
  }
  return references;
}

export interface ParsedReport {
  report: Report | null;
  /** Human-readable reasons individual findings or the whole file were rejected. */
  errors: string[];
}

/**
 * Parse the JSON file the agent wrote. A single malformed finding is dropped
 * with an explanation rather than discarding the rest of the review — a
 * review that surfaces four of five findings beats one that surfaces none.
 */
export function parseReport(raw: string): ParsedReport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    return {
      report: null,
      errors: [`not valid JSON: ${cause instanceof Error ? cause.message : String(cause)}`],
    };
  }
  // Accept a bare array of findings as well as the documented envelope.
  const envelope: Record<string, unknown> = Array.isArray(parsed)
    ? { findings: parsed }
    : typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : {};
  const rawFindings = envelope.findings ?? envelope.issues ?? envelope.comments;
  if (!Array.isArray(rawFindings)) {
    return {
      report: null,
      errors: ['expected an object with a "findings" array, or a bare array of findings'],
    };
  }
  const errors: string[] = [];
  const findings: Finding[] = [];
  rawFindings.forEach((entry, index) => {
    const result = findingSchema.safeParse(normalizeFinding(entry));
    if (result.success) {
      findings.push(result.data);
    } else {
      const detail = result.error.issues
        .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
        .join("; ");
      errors.push(`finding ${index + 1} dropped — ${detail}`);
    }
  });
  return {
    // `summary` is what a report written before overviews existed called it.
    report: {
      purpose: str(envelope.purpose),
      purposeDetails: str(envelope.purposeDetails),
      overview: str(envelope.overview ?? envelope.summary),
      overviewDetails: str(envelope.overviewDetails),
      findings,
    },
    errors,
  };
}

/** The schema text embedded in the prompt and printed by `bb code-review schema`. */
export const FINDINGS_SCHEMA_TEXT = `{
  "purpose": "Markdown: 2-4 bold-led bullets, the problem this PR solves and its approach, in plain words. See below.",
  "purposeDetails": "Markdown: the same story at more length, for a reader new to this code. See below.",
  "overview": "Markdown: 3-5 bold-led bullets, the change at a glance. See below.",
  "overviewDetails": "Markdown: the same points in full, each with a small code snippet. See below.",
  "findings": [
    {
      "file": "src/server/auth.ts",       // FULL repo-relative path, never a bare filename
      "startLine": 42,                     // first affected line in the NEW file (null if none)
      "endLine": 45,                       // last affected line; same as startLine for one line
      "side": "RIGHT",                     // RIGHT = the new file, LEFT = the old file
      "severity": "blocker|high|medium|low|nit",
      "category": "correctness",           // free-form, e.g. correctness, security, tests, naming
      "title": "Session token is compared non-constant-time",
      "summary": "The gist, for the list view. Two sentences at most.",
      "suggestedFix": "How you would fix it. Omit when you have no concrete fix.",
      "suggestedComment": "The exact review comment text to post on the PR.",
      "references": [                      // code the reader should look at
        { "file": "src/server/session.ts",  // full repo-relative path here too
          "startLine": 88, "endLine": 92,
          "note": "the comparison this one should match" }
      ]
    }
  ]
}`;

// ---------------------------------------------------------------------------
// The review prompt
// ---------------------------------------------------------------------------

export interface ReviewPromptArgs {
  repo: string;
  number: number;
  title: string;
  reviewId: string;
  findingsPath: string;
  /** Skill names to invoke, in order. */
  skills: string[];
  /** Free-form extra instructions from plugin settings. */
  extraInstructions: string;
  /** Head commit the fetched diff is pinned to. */
  headSha: string;
  /**
   * Whether the thread's checkout was started at `headSha`. When it could not
   * be, the checkout is on the project's default branch and the agent must
   * not mistake it for the code under review.
   */
  checkoutAtHead: boolean;
}

export function buildReviewPrompt(args: ReviewPromptArgs): string {
  const ref = `${args.repo}#${args.number}`;
  const skillStep =
    args.skills.length === 0
      ? "Review the change for correctness bugs, missing tests, security issues, and design problems."
      : [
          "Run each of these reviews, in order, and merge what they find:",
          ...args.skills.map((skill) => `  - the \`${skill}\` skill`),
        ].join("\n");
  return [
    `Review GitHub pull request ${ref} — ${args.title}`,
    "",
    "## 1. Read the change",
    "",
    "The plugin has already fetched everything from GitHub, so you do NOT need `gh`",
    "and you do NOT need network access. Read it with:",
    "",
    `    bb code-review context --review ${args.reviewId}`,
    `    bb code-review diff --review ${args.reviewId}`,
    "",
    `The diff is pinned to the head commit the review started from (${args.headSha.slice(0, 12)}),`,
    "so its line numbers are the ones your findings should use. If the diff is too",
    "large to print at once, `diff` says so and lists the files; read them one at a",
    `time with \`bb code-review diff --review ${args.reviewId} --file <path>\`.`,
    "",
    ...(args.checkoutAtHead
      ? [
          `Your checkout is at that same head commit, so the PR's changes are already in it.`,
          "Read the surrounding code there too — a diff alone rarely shows whether a change",
          "is correct.",
        ]
      : [
          "Your checkout could NOT be put on that commit: it is on the project's default",
          "branch, so it is missing this PR's changes and its line numbers differ from the",
          "diff's. Read surrounding code there for context only, and take every line number",
          "and snippet from the diff. Say in your summary that the checkout was not on the PR.",
        ]),
    "",
    "## 2. Review it",
    "",
    skillStep,
    args.extraInstructions.trim() === "" ? null : `\n${args.extraInstructions.trim()}`,
    "",
    "Only report findings you have actually verified against the code. Skip anything",
    "you cannot point at a specific file and line for.",
    "",
    "## 3. Write the findings file",
    "",
    `Write your findings as JSON to \`${args.findingsPath}\` (create parent directories`,
    "if needed), matching this schema exactly:",
    "",
    "```json",
    FINDINGS_SCHEMA_TEXT,
    "```",
    "",
    "`suggestedComment` is posted verbatim to GitHub, so write it as a review comment",
    "addressed to the PR author — not as a note to yourself.",
    "",
    "`suggestedFix` is for the reviewer, not the author: how you would fix it, in a",
    "sentence or two, or the change itself when it is small enough to show. Leave it",
    "empty rather than padding it — no fix in mind is useful information.",
    "",
    "## How to write the comment",
    "",
    "It has to stand on its own: the reader has the diff and nothing else. Apart from",
    "`suggestedFix`, there is no other prose field — do not write a separate write-up",
    "of the finding anywhere.",
    "",
    "**Default to two or three sentences.** What is wrong, and the question you want",
    "answered. Nothing else:",
    "",
    "> This waits on `isLoading` but not on failure, so a 5xx renders the instance with",
    "> every admin-enabled feature silently off. Could we treat an errored read the same",
    "> as an unloaded one?",
    "",
    "**Only when the reader could not get there from the diff alone**, lay the path out",
    "in steps. Earn the extra length — if the chain is one hop, keep it to prose:",
    "",
    "> Should this wait on the error case too, not just `isLoading`?",
    ">",
    "> I think this can happen:",
    "> 1. `instanceFeatures.get` fails — offline, or a 5xx",
    "> 2. The query settles anyway: `isLoading` false, `features` null",
    "> 3. `activeFeatures` falls back to `EMPTY_FEATURES`",
    "> 4. The instance renders with every admin-enabled feature off, and nothing says so",
    ">",
    "> Could the query return `isError`, and this treat an errored read like an unloaded one?",
    "",
    "Rules that hold either way:",
    "",
    "- **Name real symbols and paths.** `EMPTY_FEATURES`, `useSetSpaceFeature`,",
    "  `client/data/spaces.ts:258` — precise and greppable. What to avoid is the",
    "  *unnamed* abstraction: \"the instance snapshot\", \"a non-space read\". If a",
    "  concept has no name in the code, describe it in plain words instead.",
    "- **One idea per paragraph**, and a blank line between them. A ten-line block of",
    "  prose does not get read.",
    "- **Ask, do not pronounce.** \"Could this…?\", \"Should this…?\" — you may have",
    "  missed something the author knows.",
    "- **Offer the alternative last**, in one sentence, when there is an obvious one.",
    "- **No preamble.** Not \"Great work, but…\", not \"Minor nit:\", not restating the",
    "  diff back to the author.",
    "",
    "## Point at the code that backs it up",
    "",
    "`references` is where context goes, not prose. Each entry names a real place in",
    "the repository and says in **one line** what the reader should look at there:",
    "",
    "```json",
    '  \"references\": [',
    '    { \"file\": \"client/data/spaces.ts\", \"startLine\": 258, \"endLine\": 297,',
    '      \"note\": \"useSetSpaceFeature — the same write, with rollback\" },',
    '    { \"file\": \"client/component/reaction-types.tsx\", \"startLine\": 161, \"endLine\": 161,',
    '      \"note\": \"a useSpaceFeatures reader that goes stale\" }',
    "  ]",
    "```",
    "",
    "The panel puts that code on screen beside the issue, so a reference saves the",
    "reviewer the lookup that would otherwise be a paragraph of explanation. Include",
    "the ones that decide whether the finding is right — the function it contradicts,",
    "the existing pattern it diverges from, the caller that reaches it, the test that",
    "should have caught it. Leave out anything the reader would not open.",
    "",
    "**Every path must be the full repo-relative path** — `e2e-tests/tests/login.spec.ts`,",
    "never `login.spec.ts`. That applies to `file`, to every `references` entry, and to any",
    "`path:line` you cite in your prose, the overview included. Submitting is rejected if a path is not a real file",
    "in the repository, so use `bb code-review files` or the diff to check one you are unsure of.",
    "",
    "## Write the purpose",
    "",
    "The purpose is for the reviewer, and is never posted. It is the very first thing they",
    "read: why this pull request exists — the problem it solves and the broad approach it",
    "takes — explained so that someone who does not know this code well still understands",
    "why the work is needed and what it does about it.",
    "",
    "Do not just restate the PR description: descriptions are often vague, written for",
    "people who already know the context, or out of date with the code. Work the story out",
    "from the code itself, the description, the commits, linked issues and the discussion,",
    "and where they disagree, go by the code. Explain any term specific to this project",
    "the first time you use it. Plain English, no jargon, no code blocks.",
    "",
    "Both parts are Markdown bullets that open with a short **bold clause**.",
    "",
    "`purpose` is the condensed version, always on screen: two to four bullets, one or two",
    "lines each. The first says the problem — what goes wrong or is missing today, and for",
    "whom. The next says the approach, in broad strokes rather than code.",
    "",
    "If the change does not look useful — the problem it fixes does not seem to happen, the",
    "approach does not actually solve it, it duplicates something the code already does, or",
    "you cannot tell what it is for — say so plainly in a bullet led by **Doubtful value.**",
    "and say why. Do not soften this; it is the one judgment the purpose carries. When the",
    "change is clearly worthwhile, do not add a bullet saying so.",
    "",
    "`purposeDetails` opens when the reviewer clicks the purpose. Tell the same story at more",
    "length: how things work today, in terms a newcomer can follow; a concrete case of the",
    "problem, as a short list of the steps that lead to it; why it matters; the approach",
    "and the main alternative it was chosen over, when there is one; and anything this",
    "change deliberately leaves for later. Keep it to a screenful.",
    "",
    "For example, `purpose`:",
    "",
    "```markdown",
    "- **Signed-in sessions never expired.** Anyone holding a copied login token stayed",
    "  signed in for good, even after the user stopped using the app.",
    "- **The server now times out idle sessions**, instead of trusting the browser to",
    "  forget them.",
    "```",
    "",
    "and `purposeDetails`:",
    "",
    "```markdown",
    "- **How sign-in works today.** Signing in gives the browser a token, and every request",
    "  sends it back. The token's lifetime is set only in the browser's cookie.",
    "- **What goes wrong.**",
    "  1. A user signs in on a shared computer and walks away without signing out.",
    "  2. Someone copies the token out of the browser.",
    "  3. That token keeps working indefinitely, because the server never checks its age.",
    "- **Why it matters.** A leaked token is a permanent account takeover.",
    "- **The approach.** The server records when each session was last used and refuses",
    "  sessions idle too long. The alternative, short fixed lifetimes, would sign active",
    "  users out mid-task.",
    "```",
    "",
    "## Write the overview",
    "",
    "The overview is for the reviewer, and is never posted. They read it after the purpose,",
    "before any issue: the clearest possible account of what this pull request does in the",
    "code, and how. The purpose has already said why, so do not repeat it here.",
    "It comes in two parts, both Markdown, and both made of bullets that open with a short",
    "**bold clause** saying the point, followed by the detail. No paragraphs of prose.",
    "",
    "`overview` is the condensed version, always on screen: three to five bullets, one or two",
    "lines each. The first says what the change does in the code; the rest say how.",
    "Inline code (`like this`) for the one name that matters is fine; code blocks are not.",
    "",
    "`overviewDetails` opens when the reviewer clicks the overview. Take the same points in",
    "the same order and give each one the code that makes it: a bullet, then a small",
    "snippet — usually three to eight lines, never more than about twelve — copied from the",
    "checkout, with its full repo-relative `path:line` on the line above. Cut each snippet to",
    "the lines that make the point and mark cuts with `// …`. Use a ```diff block when the",
    "point is a line that changed meaning. Add a bullet of context where it helps the",
    "reviewer judge the approach: how the code behaved before, whether this is the usual way",
    "to do it, the obvious alternative. Keep it to a screenful.",
    "",
    "Pick code that explains the change — the new core function, the changed condition, the",
    "contract other code now depends on — not boilerplate, renames or tests. Describe; do not",
    "judge. Problems belong in `findings`, and nothing in the overview should read like one.",
    "",
    "For example, `overview`:",
    "",
    "```markdown",
    "- **Sessions now expire on the server.** A token idle past its limit is rejected even",
    "  if the browser still holds it.",
    "- **Every request checks last-seen time** in `loadSession`, then refreshes it.",
    "- **Before, expiry lived only in the cookie**, so a copied token never expired.",
    "```",
    "",
    "and `overviewDetails`:",
    "",
    "````markdown",
    "- **Sessions now expire on the server.** A token idle longer than `IDLE_LIMIT_MS` is",
    "  deleted and the request is treated as signed out.",
    "",
    "  `src/server/session.ts:44`",
    "  ```ts",
    "  if (now - session.lastSeenAt > IDLE_LIMIT_MS) {",
    "    await sessions.delete(session.id);",
    "    return null;",
    "  }",
    "  ```",
    "",
    "- **Every request refreshes last-seen time**, so active users are never cut off.",
    "",
    "  `src/server/session.ts:52`",
    "  ```ts",
    "  await sessions.touch(session.id, now);",
    "  ```",
    "",
    "- **This is the usual sliding-expiry pattern.** It costs one write per request, which",
    "  the store already batches.",
    "````",
    "",
    "## 4. Submit them",
    "",
    `    bb code-review submit --review ${args.reviewId} --file ${args.findingsPath}`,
    "",
    "That imports the findings into the Code Review panel.",
    "",
    "## 5. Keep the report up to date",
    "",
    "The reviewer reads your findings in the panel and may go on discussing the pull",
    "request with you in this thread. The report stays editable for as long as that",
    "conversation goes on: whenever it changes what a finding should say — one turns",
    "out wrong, narrower, more serious, or a new problem comes up — edit the report",
    "rather than only saying so in the chat. See the current findings and their ids with:",
    "",
    `    bb code-review findings --review ${args.reviewId}`,
    "",
    "and apply changes by writing a JSON file and running:",
    "",
    `    bb code-review edit --review ${args.reviewId} --file <path>`,
    "",
    "```",
    REPORT_EDIT_SCHEMA_TEXT,
    "```",
    "",
    "Use a new file name for each edit, beside the findings file. The same rules for",
    "writing comments and paths apply.",
    "",
    "## Rules",
    "",
    "- Do NOT post anything to GitHub, approve, or request changes. Each comment is",
    "  reviewed and posted by hand from the Code Review panel.",
    "- Do NOT modify the PR, push commits, or edit files in the checkout.",
    "- If you find nothing, still submit a file with an empty `findings` array — and still",
    "  write the purpose and the overview, which are worth having on a clean change too.",
  ]
    // Only the conditional lines above are dropped; the literal blank strings
    // are the paragraph breaks that make this render as Markdown.
    .filter((line): line is string => line !== null)
    .join("\n");
}

/**
 * A question about one finding, addressed to the thread that ran the review.
 *
 * That thread already has the PR, the diff, and its own reasoning in context,
 * so this only re-states which finding is meant — enough to be unambiguous
 * when several were reported — and then asks the user's question.
 *
 * The answer comes back through `bb code-review answer`, keyed by the
 * question's id rather than by order: questions about several findings can be
 * queued up behind each other, and the id is what puts each answer on the
 * right issue however the turns interleave.
 */
export function buildFindingQuestion(args: {
  reviewId: string;
  finding: {
    id: string;
    file: string;
    startLine: number | null;
    endLine: number | null;
    title: string;
    summary: string;
    suggestedFix: string;
    suggestedComment: string;
  };
  question: string;
  questionId: string;
  /** Where the agent should write its answer file. */
  answerPath: string;
}): string {
  const { finding } = args;
  const location =
    finding.startLine === null
      ? finding.file
      : finding.endLine !== null && finding.endLine !== finding.startLine
        ? `${finding.file}:${finding.startLine}-${finding.endLine}`
        : `${finding.file}:${finding.startLine}`;
  const quote = (text: string) => "> " + text.split("\n").join("\n> ");
  return [
    `About the finding on \`${location}\` — **${finding.title}** (id \`${finding.id}\`):`,
    "",
    ...(finding.summary === "" ? [] : ["Summary:", "", quote(finding.summary), ""]),
    ...(finding.suggestedFix === "" ? [] : ["Suggested fix:", "", quote(finding.suggestedFix), ""]),
    "Draft comment:",
    "",
    quote(finding.suggestedComment),
    "",
    `My question: ${args.question}`,
    "",
    "Answer it against the code and the PR diff. Do not post anything to GitHub,",
    "and do not edit the checkout.",
    "",
    "Then put the answer on the issue in the Code Review panel, where I am reading it:",
    "",
    `1. Write \`${args.answerPath}\`:`,
    "",
    "```",
    ANSWER_SCHEMA_TEXT,
    "```",
    "",
    "2. Run:",
    "",
    "```sh",
    `bb code-review answer --question ${args.questionId} --file ${args.answerPath}`,
    "```",
    "",
    "Include `title`, `summary`, `suggestedFix` or `suggestedComment` only when your",
    "answer changes what they should say — for example the finding turned out narrower,",
    "or the comment asks something you have now answered. Each one you include",
    "replaces the old text, so write it in full and in the same style as before. Leave",
    "them all out when the finding stands as written.",
    "",
    "If the answer bears on other findings, or calls for a new one, edit the report too:",
    `\`bb code-review edit --review ${args.reviewId} --file <path>\` (\`bb code-review findings\``,
    `\`--review ${args.reviewId}\` lists them with their ids).`,
  ].join("\n");
}

/**
 * A change to a report that has already been submitted, from the review
 * thread as the discussion moves on. Applied all or nothing: a half-applied
 * edit leaves the agent guessing what landed.
 */
export const findingUpdateSchema = findingSchema.partial().extend({
  id: z.string().trim().min(1),
  /** Why it changed, one line, shown on the issue. */
  note: z.string().trim().optional(),
});
export type FindingUpdate = z.infer<typeof findingUpdateSchema>;

export interface ReportEdit {
  add: Finding[];
  update: FindingUpdate[];
  remove: Array<{ id: string; reason: string }>;
}

const reportEditEnvelopeSchema = z.object({
  add: z.array(z.unknown()).default([]),
  update: z.array(findingUpdateSchema).default([]),
  remove: z
    .array(z.object({ id: z.string().trim().min(1), reason: z.string().trim().default("") }))
    .default([]),
});

export const REPORT_EDIT_SCHEMA_TEXT = `{
  "add": [ /* new findings, each exactly as in the findings schema */ ],
  "update": [
    { "id": "<finding id>",                // from \`bb code-review findings\`
      "note": "one line on why it changed", // shown on the issue
      /* then only the fields that change, as in the findings schema:
         title, summary, suggestedFix, suggestedComment, severity, category,
         file, startLine, endLine, side, references */ }
  ],
  "remove": [ { "id": "<finding id>", "reason": "one line on why it no longer stands" } ]
}`;

export function parseReportEdit(raw: string): { edit: ReportEdit | null; errors: string[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    return {
      edit: null,
      errors: [`not valid JSON: ${cause instanceof Error ? cause.message : String(cause)}`],
    };
  }
  const envelope = reportEditEnvelopeSchema.safeParse(parsed);
  if (!envelope.success) {
    return {
      edit: null,
      errors: envelope.error.issues.map(
        (issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`,
      ),
    };
  }
  const errors: string[] = [];
  const add: Finding[] = [];
  envelope.data.add.forEach((entry, index) => {
    const result = findingSchema.safeParse(normalizeFinding(entry));
    if (result.success) {
      add.push(result.data);
    } else {
      errors.push(
        ...result.error.issues.map(
          (issue) => `add.${index}.${issue.path.join(".")}: ${issue.message}`,
        ),
      );
    }
  });
  const { update, remove } = envelope.data;
  if (add.length + update.length + remove.length === 0 && errors.length === 0) {
    errors.push('nothing to do — give at least one of "add", "update" or "remove"');
  }
  return errors.length > 0 ? { edit: null, errors } : { edit: { add, update, remove }, errors };
}

/** What the review thread writes to answer a question about a finding. */
export const answerSchema = z.object({
  /** The answer to the question, in Markdown, for the reviewer. */
  answer: z.string().trim().min(1),
  /** Replacements for the finding's own fields; absent means unchanged. */
  title: z.string().trim().min(1).optional(),
  summary: z.string().trim().optional(),
  suggestedFix: z.string().trim().optional(),
  suggestedComment: z.string().trim().min(1).optional(),
});
export type Answer = z.infer<typeof answerSchema>;

export const ANSWER_SCHEMA_TEXT = `{
  "answer": "Your answer to the question, in Markdown. Required.",
  "title": "Optional: a corrected title for the finding.",
  "summary": "Optional: a corrected gist, two sentences at most.",
  "suggestedFix": "Optional: a corrected fix. An empty string removes it.",
  "suggestedComment": "Optional: a corrected comment to post to the PR author."
}`;

export function parseAnswer(raw: string): { answer: Answer | null; error: string | null } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    return {
      answer: null,
      error: `not valid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }
  const result = answerSchema.safeParse(parsed);
  if (result.success) return { answer: result.data, error: null };
  return {
    answer: null,
    error: result.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; "),
  };
}

// ---------------------------------------------------------------------------
// Pull request listing and filtering
// ---------------------------------------------------------------------------

export interface ReviewRequest {
  /** Set for user requests. */
  login: string | null;
  /** "org/team" for team requests. */
  teamSlug: string | null;
}

export interface PullRequest {
  repo: string;
  number: number;
  title: string;
  author: string;
  url: string;
  updatedAt: string;
  isDraft: boolean;
  additions: number;
  deletions: number;
  changedFiles: number;
  headRefOid: string;
  baseRefName: string;
  headRefName: string;
  labels: string[];
  reviewRequests: ReviewRequest[];
  /** Whether it is still open, or has been merged or closed without merging. */
  state: PullRequestState;
  /**
   * Where GitHub's stacked pull requests feature puts this one: the stack's
   * number and this pull request's position in it, counting up from 1 at the
   * bottom. Null when it is in no GitHub stack. `gh pr list` cannot report
   * it, so it comes from `OPEN_PR_STACKS_QUERY`.
   */
  stack: StackEntry | null;
}

export type PullRequestState = "open" | "merged" | "closed";

export interface StackEntry {
  number: number;
  position: number;
}

interface GhPullRequest {
  number?: unknown;
  title?: unknown;
  author?: { login?: unknown } | null;
  url?: unknown;
  updatedAt?: unknown;
  isDraft?: unknown;
  additions?: unknown;
  deletions?: unknown;
  changedFiles?: unknown;
  headRefOid?: unknown;
  baseRefName?: unknown;
  headRefName?: unknown;
  labels?: Array<{ name?: unknown }> | null;
  reviewRequests?: Array<Record<string, unknown>> | null;
  state?: unknown;
}

/**
 * Most open pull requests `gh pr list` returns. It lists newest first, so a
 * limit below a repo's open count silently drops its oldest pull requests —
 * including ones still waiting on your review. gh pages through GitHub's
 * 100-per-request cap itself, so this is set well above any repo's open count.
 */
export const PR_LIST_LIMIT = 2000;

/** The `--json` field list `parsePullRequests` expects. */
export const PR_JSON_FIELDS = [
  "number",
  "title",
  "author",
  "url",
  "updatedAt",
  "isDraft",
  "additions",
  "deletions",
  "changedFiles",
  "headRefOid",
  "baseRefName",
  "headRefName",
  "labels",
  "reviewRequests",
  "state",
].join(",");

/** gh reports `OPEN`, `MERGED` or `CLOSED`; anything else is read as open. */
function pullRequestState(value: unknown): PullRequestState {
  const state = str(value).toUpperCase();
  return state === "MERGED" ? "merged" : state === "CLOSED" ? "closed" : "open";
}

export function parsePullRequests(raw: string, repo: string): PullRequest[] {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error(`gh returned a non-array PR list for ${repo}`);
  }
  return (parsed as GhPullRequest[])
    .filter((entry) => typeof entry?.number === "number")
    .map((entry) => toPullRequest(entry, repo));
}

/**
 * One pull request from `gh pr view --json PR_JSON_FIELDS` — how a merged or
 * closed one is read, since the open list leaves it out. Null when the
 * response has no number.
 */
export function parsePullRequestView(raw: string, repo: string): PullRequest | null {
  const entry = JSON.parse(raw) as GhPullRequest | null;
  return typeof entry?.number === "number" ? toPullRequest(entry, repo) : null;
}

function toPullRequest(entry: GhPullRequest, repo: string): PullRequest {
  return {
    repo,
    number: entry.number as number,
    title: str(entry.title),
    author: str(entry.author?.login),
    url: str(entry.url),
    updatedAt: str(entry.updatedAt),
    isDraft: entry.isDraft === true,
    additions: typeof entry.additions === "number" ? entry.additions : 0,
    deletions: typeof entry.deletions === "number" ? entry.deletions : 0,
    changedFiles: typeof entry.changedFiles === "number" ? entry.changedFiles : 0,
    headRefOid: str(entry.headRefOid),
    baseRefName: str(entry.baseRefName),
    headRefName: str(entry.headRefName),
    labels: (entry.labels ?? []).map((label) => str(label?.name)).filter((n) => n !== ""),
    reviewRequests: (entry.reviewRequests ?? []).map((request) => {
      // gh emits `{__typename: "Team", name, slug}` for teams (slug is
      // already "org/team") and `{__typename: "User", login}` for users.
      const isTeam = str(request.__typename) === "Team";
      return {
        login: isTeam ? null : str(request.login) || null,
        teamSlug: isTeam ? str(request.slug) || str(request.name) || null : null,
      };
    }),
    state: pullRequestState(entry.state),
    stack: null,
  };
}

// ---------------------------------------------------------------------------
// Stacks
// ---------------------------------------------------------------------------

/**
 * GitHub's stack membership for a repo's open pull requests, which `gh pr
 * list --json` has no field for. Takes `owner` and `name` variables. GraphQL
 * returns at most 100 per page, so run it with `gh api --paginate --slurp`,
 * which fills in `$endCursor` and covers every open pull request.
 */
export const OPEN_PR_STACKS_QUERY = `query OpenPullRequestStacks($owner:String!,$name:String!,$endCursor:String){
  repository(owner:$owner,name:$name){
    pullRequests(states:OPEN,first:100,after:$endCursor,orderBy:{field:CREATED_AT,direction:DESC}){
      nodes{number stack{number} stackEntry{position}}
      pageInfo{hasNextPage endCursor}
    }
  }
}`;

const stackNodeSchema = z.object({
  number: z.number(),
  stack: z.object({ number: z.number() }).nullable(),
  stackEntry: z.object({ position: z.number() }).nullable(),
});
const openPrStacksResponseSchema = z.object({
  data: z.object({
    repository: z.object({
      // A node GitHub could not resolve comes back null, and is skipped.
      pullRequests: z.object({ nodes: z.array(stackNodeSchema.nullable()) }),
    }),
  }),
});

/**
 * Each stacked pull request's place in its GitHub stack, by its number. Takes
 * `gh api --paginate --slurp` output: an array holding one response per page.
 */
export function parseStackEntries(raw: string): Map<number, StackEntry> {
  const pages = z.array(openPrStacksResponseSchema).parse(JSON.parse(raw));
  const nodes = pages.flatMap((page) => page.data.repository.pullRequests.nodes);
  const entries = new Map<number, StackEntry>();
  for (const node of nodes) {
    if (node?.stack != null && node.stackEntry !== null) {
      entries.set(node.number, { number: node.stack.number, position: node.stackEntry.position });
    }
  }
  return entries;
}

interface StackablePullRequest {
  number: number;
  headRefName: string;
  baseRefName: string;
  stack: StackEntry | null;
}

/**
 * Pull requests that build on each other, as lists of their numbers from the
 * top of the stack down to the one based on a branch outside it — so each
 * sits above the one it is based on, the way GitHub draws a stack.
 *
 * A stack GitHub knows about is taken as GitHub has it. Otherwise a pull
 * request is stacked on another when its base branch is the other's head
 * branch, which is how stacks made by other tools show. A lone pull request
 * is a stack of one. Mirrors `groupIntoStacks` in the PR manager plugin, minus
 * merged pull requests, which this list never holds.
 */
export function groupIntoStacks(prs: readonly StackablePullRequest[]): number[][] {
  const gitHubStacks = new Map<number, StackablePullRequest[]>();
  for (const pr of prs) {
    if (pr.stack === null) continue;
    gitHubStacks.set(pr.stack.number, [...(gitHubStacks.get(pr.stack.number) ?? []), pr]);
  }
  const stacks = [...gitHubStacks.values()].map((members) =>
    [...members]
      .sort((a, b) => (b.stack?.position ?? 0) - (a.stack?.position ?? 0))
      .map((pr) => pr.number),
  );
  return [...stacks, ...groupByBranches(prs.filter((pr) => pr.stack === null))];
}

function groupByBranches(prs: readonly StackablePullRequest[]): number[][] {
  const byHead = new Map<string, StackablePullRequest>();
  for (const pr of prs) if (!byHead.has(pr.headRefName)) byHead.set(pr.headRefName, pr);
  const children = new Map<number, StackablePullRequest[]>();
  const roots: StackablePullRequest[] = [];
  for (const pr of prs) {
    const parent = byHead.get(pr.baseRefName);
    if (parent === undefined || parent === pr) roots.push(pr);
    else children.set(parent.number, [...(children.get(parent.number) ?? []), pr]);
  }
  const placed = new Set<number>();
  const collect = (pr: StackablePullRequest, into: number[]) => {
    if (placed.has(pr.number)) return;
    placed.add(pr.number);
    into.push(pr.number);
    for (const child of children.get(pr.number) ?? []) collect(child, into);
  };
  const stacks: number[][] = [];
  // Branches based on each other in a loop have no root, so whatever is left
  // after the roots starts a stack of its own rather than going missing.
  for (const start of [...roots, ...prs]) {
    if (placed.has(start.number)) continue;
    const basedFirst: number[] = [];
    collect(start, basedFirst);
    stacks.push(basedFirst.reverse());
  }
  return stacks;
}

export type PrFilter =
  // Careful: "mine" means a review was requested from you, while "authored"
  // means you opened it. They are different lists and neither implies the
  // other.
  | { kind: "all" }
  | { kind: "mine" }
  | { kind: "my-teams" }
  | { kind: "team"; teamSlug: string }
  | { kind: "authored" };

export interface FilterContext {
  viewer: string;
  /** "org/team" slugs the viewer belongs to. */
  myTeams: string[];
}

function isViewer(login: string, viewer: string): boolean {
  return login.toLowerCase() === viewer.toLowerCase();
}

function requestedFromUser(pr: PullRequest, login: string): boolean {
  return pr.reviewRequests.some(
    (request) => request.login !== null && request.login.toLowerCase() === login.toLowerCase(),
  );
}

function requestedFromTeam(pr: PullRequest, teamSlug: string): boolean {
  return pr.reviewRequests.some(
    (request) =>
      request.teamSlug !== null && request.teamSlug.toLowerCase() === teamSlug.toLowerCase(),
  );
}

/**
 * True when the pull request carries a review request the viewer is expected
 * to answer — named personally, or through one of their teams. GitHub clears
 * that request when the review is submitted, so this going false is the
 * plugin's signal that a review is finished with.
 */
export function awaitsReviewFrom(pr: PullRequest, context: FilterContext): boolean {
  return (
    requestedFromUser(pr, context.viewer) ||
    context.myTeams.some((team) => requestedFromTeam(pr, team))
  );
}

/**
 * Filter client-side rather than through GitHub's search qualifiers.
 * `review-requested:@me` silently folds in team requests, so it cannot tell
 * "someone asked me" apart from "someone asked a team I happen to be in" —
 * which is exactly the distinction this panel's filters exist to make.
 */
export function filterPullRequests(
  prs: PullRequest[],
  filter: PrFilter,
  context: FilterContext,
): PullRequest[] {
  // The one filter that is explicitly about your own work.
  if (filter.kind === "authored") {
    return prs.filter((pr) => isViewer(pr.author, context.viewer));
  }
  // Everywhere else your own pull requests are not yours to review — GitHub
  // will not even accept a self-review — so they are left out.
  const reviewable = prs.filter((pr) => !isViewer(pr.author, context.viewer));
  switch (filter.kind) {
    case "all":
      return reviewable;
    case "mine":
      return reviewable.filter((pr) => requestedFromUser(pr, context.viewer));
    case "my-teams":
      return reviewable.filter((pr) =>
        context.myTeams.some((team) => requestedFromTeam(pr, team)),
      );
    case "team":
      return reviewable.filter((pr) => requestedFromTeam(pr, filter.teamSlug));
  }
}

// ---------------------------------------------------------------------------
// Unified patch splitting
// ---------------------------------------------------------------------------

export interface FilePatch {
  path: string;
  patch: string;
}

/**
 * Split `gh pr diff` output into one patch per file. BB's Diff component takes
 * a patch for exactly one file, and a PR diff is many.
 */
export function splitUnifiedDiff(diff: string): FilePatch[] {
  const files: FilePatch[] = [];
  let current: string[] | null = null;
  let path = "";
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      if (current !== null) files.push({ path, patch: current.join("\n") });
      current = [line];
      // `diff --git a/<path> b/<path>`; prefer the b-side (the new path).
      const match = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
      path = match === null ? "" : match[2];
      continue;
    }
    if (current !== null) current.push(line);
  }
  if (current !== null) files.push({ path, patch: current.join("\n") });
  return files.filter((file) => file.path !== "");
}

/** `owner/name` from any GitHub remote URL (https, ssh, git@), else null. */
export function parseGithubRemote(url: string): string | null {
  const match = url
    .trim()
    .match(/github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/);
  return match === null ? null : `${match[1]}/${match[2]}`;
}

export function isRepoName(value: unknown): value is string {
  return typeof value === "string" && /^[\w.-]+\/[\w.-]+$/.test(value);
}

/** Parse the multiline `repos` setting into a deduplicated owner/repo list. */
export function parseRepoList(value: string): string[] {
  const seen = new Set<string>();
  for (const entry of value.split(/[\s,]+/)) {
    const repo = entry.trim().replace(/^https?:\/\/github\.com\//, "").replace(/\.git$/, "");
    if (isRepoName(repo) && !seen.has(repo)) seen.add(repo);
  }
  return [...seen];
}

/** Parse the multiline `reviewSkills` setting into an ordered skill-name list. */
export function parseSkillList(value: string): string[] {
  const seen = new Set<string>();
  for (const entry of value.split(/[\s,]+/)) {
    const skill = entry.trim().replace(/^\//, "");
    if (skill !== "" && !seen.has(skill)) seen.add(skill);
  }
  return [...seen];
}

// ---------------------------------------------------------------------------
// Posting a comment
// ---------------------------------------------------------------------------

export interface PostCommentArgs {
  repo: string;
  number: number;
  body: string;
  /** Head commit the inline comment anchors to; unused for issue comments. */
  headSha: string;
  file: string;
  startLine: number | null;
  endLine: number | null;
  side: "LEFT" | "RIGHT";
  kind: PostKind;
}

/**
 * The `gh api` argv for posting one finding. Extracted from the request path
 * because GitHub's line rules are fiddly enough to be worth testing directly:
 * `line` is the LAST line of the range, `start_line` is only valid for a
 * genuine multi-line range, and a finding with no line anchor has to fall back
 * to a plain PR comment.
 */
export function buildPostCommentArgs(args: PostCommentArgs): string[] {
  if (args.kind === "pull-request") {
    return [
      "api", "-X", "POST",
      `repos/${args.repo}/issues/${args.number}/comments`,
      "-f", `body=${args.body}`,
    ];
  }
  // A file-level comment: GitHub accepts it for any file the PR touches, and
  // shows it against that file rather than at the bottom of the conversation.
  if (args.kind === "file" || args.startLine === null) {
    return [
      "api", "-X", "POST",
      `repos/${args.repo}/pulls/${args.number}/comments`,
      "-f", `body=${args.body}`,
      "-f", `commit_id=${args.headSha}`,
      "-f", `path=${args.file}`,
      "-f", "subject_type=file",
    ];
  }
  const end = args.endLine ?? args.startLine;
  const argv = [
    "api", "-X", "POST",
    `repos/${args.repo}/pulls/${args.number}/comments`,
    "-f", `body=${args.body}`,
    "-f", `commit_id=${args.headSha}`,
    "-f", `path=${args.file}`,
    "-F", `line=${end}`,
    "-f", `side=${args.side}`,
  ];
  if (end > args.startLine) {
    argv.push("-F", `start_line=${args.startLine}`, "-f", `start_side=${args.side}`);
  }
  return argv;
}

// ---------------------------------------------------------------------------
// The fetched PR snapshot
// ---------------------------------------------------------------------------
//
// The plugin fetches the PR once, when a review starts, and serves it to the
// review agent over the `bb code-review` CLI. That keeps GitHub access on the
// server — where gh is configured and unsandboxed — and pins the agent to one
// snapshot, so the line numbers in its findings match the diff it read even if
// the PR moves underneath it.

/** Combined stdout+stderr must fit PLUGIN_CLI_OUTPUT_MAX_BYTES (1 MiB); the
 *  host rejects an over-large result atomically rather than clipping it, so
 *  stay well under and page instead. */
export const CLI_OUTPUT_BUDGET = 800_000;

export interface PrComment {
  author: string;
  body: string;
  createdAt: string;
  /** Set for inline review comments. */
  file: string | null;
  line: number | null;
}

export interface ChangedFile {
  path: string;
  additions: number;
  deletions: number;
}

export interface PrSnapshot {
  title: string;
  body: string;
  author: string;
  state: string;
  isDraft: boolean;
  baseRefName: string;
  headRefName: string;
  headSha: string;
  comments: PrComment[];
  reviewComments: PrComment[];
  files: ChangedFile[];
}

interface GhPrView {
  title?: unknown;
  body?: unknown;
  author?: { login?: unknown } | null;
  state?: unknown;
  isDraft?: unknown;
  baseRefName?: unknown;
  headRefName?: unknown;
  headRefOid?: unknown;
  comments?: Array<Record<string, unknown>> | null;
  files?: Array<Record<string, unknown>> | null;
}

/** The `--json` field list `parsePrSnapshot` expects from `gh pr view`. */
export const PR_VIEW_JSON_FIELDS = [
  "title",
  "body",
  "author",
  "state",
  "isDraft",
  "baseRefName",
  "headRefName",
  "headRefOid",
  "comments",
  "files",
].join(",");

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function commentAuthor(row: Record<string, unknown>): string {
  const author = row.author;
  if (typeof author === "object" && author !== null) {
    const login = str((author as Record<string, unknown>).login);
    if (login !== "") return login;
  }
  const user = row.user;
  if (typeof user === "object" && user !== null) {
    return str((user as Record<string, unknown>).login);
  }
  return "";
}

export function parsePrSnapshot(raw: string): PrSnapshot {
  const view = JSON.parse(raw) as GhPrView;
  return {
    title: str(view.title),
    body: str(view.body),
    author: str(view.author?.login),
    state: str(view.state),
    isDraft: view.isDraft === true,
    baseRefName: str(view.baseRefName),
    headRefName: str(view.headRefName),
    headSha: str(view.headRefOid),
    comments: (view.comments ?? []).map((row) => ({
      author: commentAuthor(row),
      body: str(row.body),
      createdAt: str(row.createdAt),
      file: null,
      line: null,
    })),
    reviewComments: [],
    files: (view.files ?? []).map((row) => ({
      path: str(row.path),
      additions: num(row.additions),
      deletions: num(row.deletions),
    })),
  };
}

/**
 * Inline review comments, from `gh api repos/{o}/{r}/pulls/{n}/comments`. A
 * repo can refuse this endpoint, so callers treat a failure as "no comments"
 * rather than failing the whole review.
 */
export function parseReviewComments(raw: string): PrComment[] {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) return [];
  return (parsed as Array<Record<string, unknown>>).map((row) => ({
    author: commentAuthor(row),
    body: str(row.body),
    createdAt: str(row.created_at),
    file: str(row.path) === "" ? null : str(row.path),
    line:
      typeof row.line === "number"
        ? row.line
        : typeof row.original_line === "number"
          ? row.original_line
          : null,
  }));
}

function renderComments(label: string, comments: PrComment[]): string[] {
  if (comments.length === 0) return [];
  const lines = [`## ${label}`, ""];
  for (const comment of comments) {
    const where = comment.file === null ? "" : ` on ${comment.file}${comment.line === null ? "" : `:${comment.line}`}`;
    lines.push(`### ${comment.author || "(unknown)"}${where}`, "", comment.body || "(empty)", "");
  }
  return lines;
}

/** The Markdown `bb code-review context` prints for the review agent. */
export function formatContext(reviewId: string, snapshot: PrSnapshot): string {
  const totals = snapshot.files.reduce(
    (acc, file) => ({ add: acc.add + file.additions, del: acc.del + file.deletions }),
    { add: 0, del: 0 },
  );
  return [
    `# ${reviewId} — ${snapshot.title}`,
    "",
    `- Author: ${snapshot.author || "(unknown)"}`,
    `- State: ${snapshot.state}${snapshot.isDraft ? " (draft)" : ""}`,
    `- Branch: ${snapshot.headRefName} → ${snapshot.baseRefName}`,
    `- Head commit: ${snapshot.headSha}`,
    `- Changes: ${snapshot.files.length} file${snapshot.files.length === 1 ? "" : "s"}, +${totals.add} −${totals.del}`,
    "",
    "## Description",
    "",
    snapshot.body.trim() === "" ? "(no description)" : snapshot.body,
    "",
    ...renderComments("Discussion", snapshot.comments),
    ...renderComments("Existing review comments", snapshot.reviewComments),
    "## Changed files",
    "",
    ...(snapshot.files.length === 0
      ? ["(none)"]
      : snapshot.files.map((file) => `- ${file.path} (+${file.additions} −${file.deletions})`)),
    "",
    `Read the diff with \`bb code-review diff --review ${reviewId}\`.`,
  ].join("\n");
}

/** The per-file table `diff` prints instead of a diff too large for one call. */
export function formatFileList(reviewId: string, files: FilePatch[]): string {
  return [
    `The diff is too large to print in one call (${files.length} files).`,
    "Read it one file at a time:",
    "",
    ...files.map(
      (file) => `    bb code-review diff --review ${reviewId} --file ${file.path}`,
    ),
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Where a finding points
// ---------------------------------------------------------------------------

/** Extensions a `path:line` citation is allowed to end in. Without this,
 *  "github.com:443" and similar read as file references. */
const SOURCE_EXTENSIONS = new Set([
  "bash", "c", "cc", "cjs", "conf", "cpp", "cs", "css", "dart", "ex", "exs",
  "go", "gql", "gradle", "graphql", "h", "hpp", "html", "ini", "java", "js",
  "json", "jsx", "kt", "kts", "less", "lua", "m", "md", "mdx", "mjs", "mm",
  "php", "pl", "proto", "py", "r", "rb", "rs", "sass", "scala", "scss", "sh",
  "sql", "svelte", "swift", "tf", "toml", "ts", "tsx", "vue", "xml", "yaml",
  "yml", "zsh",
]);

const CITATION = /((?:[\w.@-]+\/)*[\w.@-]+\.([A-Za-z0-9]{1,8})):(\d+)(?:\s*(?:-|–|to)\s*(\d+))?/g;

export interface Citation {
  file: string;
  startLine: number | null;
  endLine: number | null;
}

/**
 * Pull `path/to/file.ts:42` / `file.ts:42-48` references out of prose. Agents
 * cite supporting code inline far more often than they fill in a structured
 * field, and those citations are exactly the code worth showing next to the
 * finding.
 */
export function extractCitations(text: string): Citation[] {
  const found: Citation[] = [];
  for (const match of text.matchAll(CITATION)) {
    const [whole, file, extension, start, end] = match;
    if (!SOURCE_EXTENSIONS.has((extension ?? "").toLowerCase())) continue;
    // Skip the tail of a URL, where the "path" is a host and the "line" a port.
    const before = text.slice(Math.max(0, (match.index ?? 0) - 12), match.index ?? 0);
    if (before.includes("://")) continue;
    void whole;
    const startLine = Number(start);
    const endLine = end === undefined ? startLine : Number(end);
    found.push({
      file: file as string,
      startLine,
      endLine: endLine < startLine ? startLine : endLine,
    });
  }
  return found;
}

export interface FindingLocation {
  file: string;
  startLine: number | null;
  endLine: number | null;
  /** Why this location matters; empty for the finding's own site. */
  note: string;
  /** True for the file the finding is filed against. */
  isPrimary: boolean;
}

function locationKey(location: { file: string; startLine: number | null }): string {
  return `${location.file}:${location.startLine ?? ""}`;
}

/**
 * Every place a finding points at, in the order to show them: its own site
 * first, then anything it explicitly referenced, then anything it cited in
 * prose. Deduplicated, because a finding usually does all three for the same
 * line.
 */
export function findingLocations(
  finding: {
    file: string;
    startLine: number | null;
    endLine: number | null;
    summary?: string;
    suggestedComment: string;
    references?: Reference[];
  },
  /**
   * Maps a cited path to its real one. Applied BEFORE deduplication, so a
   * finding that says both "a.ts:10" and "src/a.ts:10" yields one location
   * rather than two of the same line.
   */
  resolvePath: (file: string) => string = (file) => file,
): FindingLocation[] {
  const locations: FindingLocation[] = [
    {
      file: finding.file,
      startLine: finding.startLine,
      endLine: finding.endLine,
      note: "",
      isPrimary: true,
    },
  ];
  for (const reference of finding.references ?? []) {
    locations.push({ ...reference, isPrimary: false });
  }
  // A comment regularly names another file in passing — `client/data/spaces.ts:258`
  // — and that is worth showing beside the issue even without a `references`
  // entry for it.
  const prose = [finding.summary ?? "", finding.suggestedComment].join("\n");
  for (const citation of extractCitations(prose)) {
    locations.push({ ...citation, note: "", isPrimary: false });
  }
  const seen = new Set<string>();
  return locations
    .map((location) => ({ ...location, file: resolvePath(location.file) }))
    .filter((location) => {
      const key = locationKey(location);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

/** Trim prose to a sentence boundary near `limit` characters. */
function clampSentences(text: string, limit: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= limit) return collapsed;
  const cut = collapsed.slice(0, limit);
  const boundary = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("; "));
  return boundary > limit * 0.5 ? cut.slice(0, boundary + 1) : `${cut.trimEnd()}…`;
}

/**
 * The gist for the list view. Prefers what the agent wrote, and falls back to
 * the comment so findings recorded before `summary` existed still
 * read well.
 */
export function findingGist(finding: { summary?: string; suggestedComment: string }): string {
  const summary = (finding.summary ?? "").trim();
  return clampSentences(summary === "" ? finding.suggestedComment : summary, 240);
}

// ---------------------------------------------------------------------------
// GitHub deep links
// ---------------------------------------------------------------------------

/**
 * A permalink to a file at a commit, with the lines highlighted.
 *
 * Used for lines outside the diff, where a PR-diff anchor scrolls nowhere:
 * the blob view always shows the code, at the exact commit reviewed.
 */
export function githubBlobUrl(args: {
  repo: string;
  sha: string;
  file: string;
  startLine: number | null;
  endLine: number | null;
}): string {
  const path = args.file.split("/").map(encodeURIComponent).join("/");
  const base = `https://github.com/${args.repo}/blob/${args.sha}/${path}`;
  if (args.startLine === null) return base;
  const end = args.endLine;
  return end !== null && end !== args.startLine
    ? `${base}#L${args.startLine}-L${end}`
    : `${base}#L${args.startLine}`;
}

export function githubPrUrl(repo: string, number: number): string {
  return `https://github.com/${repo}/pull/${number}`;
}

/**
 * A PR's diff, anchored at one file and optionally one line. GitHub anchors
 * each file by `diff-<sha256 of the repo-relative path>`; the caller supplies
 * that digest so this stays free of a crypto dependency.
 */
export function githubPrFileUrl(args: {
  repo: string;
  number: number;
  pathDigest: string;
  line?: number | null;
  side?: "LEFT" | "RIGHT";
}): string {
  const suffix =
    args.line == null ? "" : `${args.side === "LEFT" ? "L" : "R"}${args.line}`;
  return `${githubPrUrl(args.repo, args.number)}/files#diff-${args.pathDigest}${suffix}`;
}

/**
 * Resolve a cited path against the paths the PR actually touches.
 *
 * Agents cite bare filenames constantly — "login.spec.ts:28" when the file is
 * really "e2e-tests/tests/login.spec.ts". Left alone those 404, so a useful
 * reference turns into a broken row. A suffix match against the PR's own file
 * list fixes the common case; anything ambiguous is left exactly as written
 * rather than guessed at.
 */
/** Directory segments of a path, e.g. "a/b/c.ts" -> ["a", "b"]. */
function directorySegments(path: string): string[] {
  return path.split("/").slice(0, -1);
}

/** How many leading directory segments two paths share. */
function sharedDepth(a: string, b: string): number {
  const left = directorySegments(a);
  const right = directorySegments(b);
  let depth = 0;
  while (depth < left.length && depth < right.length && left[depth] === right[depth]) depth += 1;
  return depth;
}

function pickCandidate(file: string, paths: readonly string[], nearTo: string): string | null {
  if (paths.includes(file)) return file;
  const candidates = paths.filter((candidate) => candidate.endsWith(`/${file}`));
  if (candidates.length <= 1) return candidates[0] ?? null;
  if (nearTo === "") return null;
  // Several files share this name — "index.ts" and friends are a quarter of a
  // real repo — so rank by how much of the directory path they share with the
  // file the finding is about.
  const ranked = candidates
    .map((candidate) => ({ candidate, depth: sharedDepth(candidate, nearTo) }))
    .sort((a, b) => b.depth - a.depth);
  const best = ranked[0];
  if (best === undefined) return null;
  // A tie at the top is a genuine coin flip; leave it unresolved.
  if (ranked[1]?.depth === best.depth) return null;
  // Sharing only a top-level directory is not proximity: for a finding in
  // packages/shared/src/orpc/procedures, "packages/theme/src/index.ts" shares
  // one segment and is plainly the wrong index.ts. Require the candidate to
  // sit under at least half of the target's directories.
  return best.depth * 2 >= directorySegments(nearTo).length ? best.candidate : null;
}

/**
 * Resolve a cited path against the repo.
 *
 * Findings are required to carry full repo-relative paths and `bb code-review
 * submit` rejects ones that do not, so this is a fallback for the times an
 * agent does it anyway, and for findings recorded before the rule existed.
 * Exact match wins, then a single possibility, then the candidate nearest the
 * file the finding is about. A real tie is left as written.
 */
export function resolveCitedPath(
  file: string,
  /** The PR's own files, tried first — the likeliest thing a review means. */
  preferredPaths: readonly string[],
  /** Every path in the repo, for code the PR does not touch. */
  allPaths: readonly string[] = [],
  /** The finding's own file; ties break toward its neighbours. */
  nearTo = "",
): string {
  return (
    pickCandidate(file, preferredPaths, nearTo) ??
    pickCandidate(file, allPaths, nearTo) ??
    file
  );
}

/** Every path in the repo that a citation could plausibly have meant. */
export function citationCandidates(
  file: string,
  allPaths: readonly string[],
): string[] {
  return allPaths.filter((candidate) => candidate === file || candidate.endsWith(`/${file}`));
}

/** True when a path still looks like a bare or partial citation. */
export function needsPathResolution(file: string, knownPaths: readonly string[]): boolean {
  return !knownPaths.includes(file);
}


/** A finding path that does not name a real file in the repository. */
export interface BadPath {
  /** 1-based index of the finding in the submitted file. */
  finding: number;
  field: string;
  file: string;
  candidates: string[];
}

/**
 * Check every path a report cites against the repository's real paths.
 *
 * This is what makes "use full repo-relative paths" more than advice: submit
 * refuses the file and names each bad path, so the agent fixes them rather
 * than leaving the panel to guess later.
 */
export function findBadPaths(
  findings: readonly Finding[],
  repoPaths: readonly string[],
): BadPath[] {
  if (repoPaths.length === 0) return [];
  const known = new Set(repoPaths);
  const bad: BadPath[] = [];
  const check = (index: number, field: string, file: string) => {
    if (known.has(file)) return;
    bad.push({
      finding: index + 1,
      field,
      file,
      candidates: citationCandidates(file, repoPaths).slice(0, 5),
    });
  };
  findings.forEach((finding, index) => {
    check(index, "file", finding.file);
    finding.references.forEach((reference, refIndex) => {
      check(index, `references[${refIndex}].file`, reference.file);
    });
  });
  return bad;
}

/** The message `submit` prints when a report cites paths that do not exist. */
export function formatBadPaths(bad: readonly BadPath[]): string {
  return [
    `${bad.length} path${bad.length === 1 ? " does" : "s do"} not name a real file in the repository.`,
    "Use the full repo-relative path, as `bb code-review files` lists them:",
    "",
    ...bad.map((entry) => {
      const suggestion =
        entry.candidates.length === 1
          ? `  -> did you mean ${entry.candidates[0]}?`
          : entry.candidates.length > 1
            ? `  -> could be: ${entry.candidates.join(", ")}`
            : "  -> no file with that name exists at this commit";
      return `finding ${entry.finding}, ${entry.field}: ${entry.file}\n${suggestion}`;
    }),
    "",
    "Fix the paths and submit again.",
  ].join("\n");
}

/**
 * Turn a failed `gh api` call into something a reader can act on.
 *
 * gh writes the API response body to stdout and a one-line summary to stderr,
 * so reporting stderr alone reduces "user_id can only have one pending review
 * per pull request" to "Validation Failed (HTTP 422)" — the useful half is
 * exactly the half that was being dropped.
 */
export function describeGitHubError(stdout: string, stderr: string): string {
  const short = stderr.trim();
  try {
    const parsed: unknown = JSON.parse(stdout);
    if (typeof parsed !== "object" || parsed === null) return short;
    const row = parsed as { message?: unknown; errors?: unknown };
    const details = Array.isArray(row.errors)
      ? row.errors
          .map((entry) => {
            if (typeof entry === "string") return entry;
            if (typeof entry !== "object" || entry === null) return "";
            const detail = entry as { message?: unknown; code?: unknown; field?: unknown };
            if (typeof detail.message === "string") return detail.message;
            return typeof detail.code === "string"
              ? `${String(detail.field ?? "")} ${detail.code}`.trim()
              : "";
          })
          .filter((entry) => entry !== "")
      : [];
    const message = typeof row.message === "string" ? row.message : "";
    const full = [message, ...details].filter((entry) => entry !== "").join(" — ");
    return full === "" ? short : full;
  } catch {
    // Not a JSON body (network error, gh usage error); stderr is all there is.
    return short;
  }
}

// ---------------------------------------------------------------------------
// Where GitHub will actually accept a comment
// ---------------------------------------------------------------------------

export interface LineRange {
  start: number;
  end: number;
}

/**
 * The line ranges a unified patch covers, on one side of the diff.
 *
 * GitHub only accepts an inline comment on a line inside a diff hunk. A
 * finding's range routinely runs past one — it describes code, not a hunk — so
 * posting has to be checked against these rather than hoped for.
 */
export function diffHunkRanges(patch: string, side: "LEFT" | "RIGHT"): LineRange[] {
  const ranges: LineRange[] = [];
  const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
  for (const line of patch.split("\n")) {
    const match = line.match(header);
    if (match === null) continue;
    const start = Number(side === "LEFT" ? match[1] : match[3]);
    const countRaw = side === "LEFT" ? match[2] : match[4];
    const count = countRaw === undefined ? 1 : Number(countRaw);
    if (!Number.isFinite(start) || count <= 0) continue;
    ranges.push({ start, end: start + count - 1 });
  }
  return ranges;
}

/** Lines a pull request deleted, sitting after `afterLine` in the new file. */
export interface RemovedLines {
  /** The new-file line these followed; 0 when they came before the first. */
  afterLine: number;
  lines: string[];
}

export interface PatchLineChanges {
  /** New-file line numbers this patch added. */
  added: number[];
  removals: RemovedLines[];
}

/**
 * What a patch did, in new-file coordinates.
 *
 * The panel shows a finding's code as the file at the reviewed commit rather
 * than as a diff, which is what makes the line numbers match the finding and
 * lets the reader ask for more context. That view cannot say whether a line is
 * new, and deleted lines are not in it at all — so this maps the patch onto it:
 * which of those lines the pull request added, and what it removed around them.
 */
export function patchLineChanges(patch: string): PatchLineChanges {
  const added: number[] = [];
  const removals: RemovedLines[] = [];
  const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
  // The new-file line most recently emitted; removals hang off it.
  let newLine = 0;
  let pending: string[] = [];
  // Everything before the first hunk header is the `diff --git`/`+++` preamble,
  // whose `+++ b/file` must not be read as an added line.
  let inHunk = false;

  const flush = () => {
    if (pending.length === 0) return;
    removals.push({ afterLine: newLine, lines: pending });
    pending = [];
  };

  for (const line of patch.split("\n")) {
    const match = line.match(header);
    if (match !== null) {
      flush();
      const start = Number(match[3]);
      newLine = Number.isFinite(start) ? start - 1 : newLine;
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("+")) {
      flush();
      newLine += 1;
      added.push(newLine);
    } else if (line.startsWith("-")) {
      pending.push(line.slice(1));
    } else if (line.startsWith(" ")) {
      flush();
      newLine += 1;
    }
    // "\ No newline at end of file" and anything else carries no position.
  }
  flush();
  return { added, removals };
}

function inAnyRange(line: number, ranges: readonly LineRange[]): boolean {
  return ranges.some((range) => line >= range.start && line <= range.end);
}

/**
 * How a comment can be attached, best first.
 *
 * - `line`: anchored to the lines, which GitHub allows only inside a diff hunk.
 * - `file`: attached to the file in the diff view. GitHub accepts this for any
 *   file in the pull request, which is most findings whose lines fall outside
 *   a hunk — much better placement than the bottom of the conversation.
 * - `pull-request`: a plain comment, the only option for a file the pull
 *   request does not touch.
 */
export type PostKind = "line" | "file" | "pull-request";

export interface PostAnchor {
  kind: PostKind;
  /** The line GitHub will anchor to; null for file and pull-request comments. */
  line: number | null;
  /** Start of a multi-line comment, or null for a single-line one. */
  startLine: number | null;
  /** True when the finding's own range had to be narrowed to fit the diff. */
  adjusted: boolean;
}

/**
 * The best attachment GitHub will accept for a finding.
 *
 * A finding's range is about the code, so it often overhangs the diff — the
 * range 137-139 against hunks ending at 137 is rejected outright, because
 * GitHub anchors at the last line. Narrowing to the part that is in the diff
 * puts the comment where the reviewer meant it instead of failing.
 */
export function resolvePostAnchor(
  finding: { startLine: number | null; endLine: number | null },
  ranges: readonly LineRange[],
  /** Whether the pull request touches this file at all. */
  fileInDiff = true,
): PostAnchor {
  const fallback: PostAnchor = fileInDiff
    ? { kind: "file", line: null, startLine: null, adjusted: false }
    : { kind: "pull-request", line: null, startLine: null, adjusted: false };
  if (finding.startLine === null) return fallback;
  // With no diff to check against, trust the finding and let GitHub rule.
  if (ranges.length === 0) {
    if (!fileInDiff) return fallback;
    const end = finding.endLine ?? finding.startLine;
    return {
      kind: "line",
      line: end,
      startLine: end > finding.startLine ? finding.startLine : null,
      adjusted: false,
    };
  }
  const wanted = { start: finding.startLine, end: finding.endLine ?? finding.startLine };
  const covered: number[] = [];
  for (let line = wanted.start; line <= wanted.end; line += 1) {
    if (inAnyRange(line, ranges)) covered.push(line);
  }
  if (covered.length === 0) return fallback;
  const line = covered[covered.length - 1] as number;
  const start = covered[0] as number;
  // A comment range must sit inside one hunk, so only span back as far as the
  // contiguous run ending at the anchor.
  let contiguousStart = line;
  while (contiguousStart > start && covered.includes(contiguousStart - 1)) {
    contiguousStart -= 1;
  }
  return {
    kind: "line",
    line,
    startLine: contiguousStart < line ? contiguousStart : null,
    adjusted: line !== wanted.end || contiguousStart !== wanted.start,
  };
}

/**
 * A quoted excerpt with a link, to prepend to a comment that cannot be
 * anchored to a line.
 *
 * A general pull request comment appears at the bottom of the conversation
 * with no code beside it, so a comment written about a specific line reads as
 * a non-sequitur. Carrying the code and a permalink into the body is the only
 * way to keep it legible.
 */
export function buildFileContextBlock(args: {
  file: string;
  startLine: number | null;
  endLine: number | null;
  blobUrl: string;
  /** The window fetched for the panel, starting at `firstLine`. */
  lines: readonly string[];
  firstLine: number;
}): string {
  const label =
    args.startLine === null
      ? args.file
      : args.endLine !== null && args.endLine !== args.startLine
        ? `${args.file}:${args.startLine}-${args.endLine}`
        : `${args.file}:${args.startLine}`;
  const link = `[\`${label}\`](${args.blobUrl})`;
  if (args.startLine === null || args.lines.length === 0) return link;

  // Quote only the cited lines; the surrounding context the panel shows is
  // there for the reviewer, not for the pull request.
  const from = Math.max(0, args.startLine - args.firstLine);
  const to = Math.max(from, (args.endLine ?? args.startLine) - args.firstLine);
  const quoted = args.lines.slice(from, to + 1);
  if (quoted.length === 0) return link;

  // Only a real extension: "Makefile" has no dot, and taking its whole name
  // as the fence language is nonsense.
  const name = args.file.split("/").pop() ?? "";
  const dot = name.lastIndexOf(".");
  const extension = dot > 0 ? name.slice(dot + 1) : "";
  const language = /^[A-Za-z0-9]{1,10}$/.test(extension) ? extension.toLowerCase() : "";
  return [link, "", `\`\`\`${language}`, ...quoted, "\`\`\`"].join("\n");
}

// ---------------------------------------------------------------------------
// The review tab
// ---------------------------------------------------------------------------

/** The action id of the review tab, shared by the registration and the tab. */
export const REVIEW_TAB_ACTION_ID = "review";

/** A `plugin-panel` entry in a thread's tab list, as BB's tab schema wants it. */
export interface ReviewPanelTab {
  id: string;
  kind: "plugin-panel";
  pluginId: string;
  actionId: string;
  title: string;
  /** Always null: the tab works out its review from the thread it is in. */
  paramsJson: null;
}

/**
 * A thread's review tab. A review thread holds exactly one review, so the tab
 * carries no params and is the same for every review.
 *
 * The id is the one BB itself gives this tab whenever it opens it with no
 * params — from `openThreadPanel` or the New tab -> Actions list — and BB
 * decides an open matches a tab already there by id. Writing the tab under any
 * other id means BB's open adds a second, identical tab. The SDK does not
 * export BB's recipe, so this mirrors it:
 * `plugin-panel:<"pluginId:actionId:", URI-encoded>:none`.
 */
export function reviewTabFor(pluginId: string): ReviewPanelTab {
  return {
    id: `plugin-panel:${encodeURIComponent(`${pluginId}:${REVIEW_TAB_ACTION_ID}:`)}:none`,
    kind: "plugin-panel",
    pluginId,
    actionId: REVIEW_TAB_ACTION_ID,
    title: "Code review",
    paramsJson: null,
  };
}
