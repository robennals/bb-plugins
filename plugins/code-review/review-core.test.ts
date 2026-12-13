import { describe, expect, it } from "vitest";
import {
  buildFileContextBlock,
  buildFindingQuestion,
  parseAnswer,
  parseReportEdit,
  buildPostCommentArgs,
  githubBlobUrl,
  formatContext,
  formatFileList,
  parsePrSnapshot,
  parseReviewComments,
  buildReviewPrompt,
  awaitsReviewFrom,
  filterPullRequests,
  groupIntoStacks,
  parseStackEntries,
  parsePullRequests,
  parseReport,
  parseRepoList,
  describeGitHubError,
  diffHunkRanges,
  patchLineChanges,
  resolvePostAnchor,
  needsPathResolution,
  parseSkillList,
  reviewTabFor,
  resolveCitedPath,
  splitUnifiedDiff,
  diffFromPrFiles,
  isDiffTooLarge,
  parseJsonLines,
  type PullRequest,
} from "./review-core";

function pr(overrides: Partial<PullRequest>): PullRequest {
  return {
    repo: "acme/app",
    number: 1,
    title: "t",
    author: "a",
    url: "",
    updatedAt: "",
    isDraft: false,
    additions: 0,
    deletions: 0,
    changedFiles: 0,
    headRefOid: "",
    baseRefName: "main",
    headRefName: "feature",
    labels: [],
    reviewRequests: [],
    stack: null,
    ...overrides,
  };
}

describe("parseReport", () => {
  const complete = {
    file: "src/a.ts",
    startLine: 4,
    endLine: 6,
    side: "RIGHT",
    severity: "high",
    category: "correctness",
    title: "Off by one",
    suggestedComment: "c",
  };


  // background and problem were a write-up nobody read. suggestedFix is not:
  // it is often the useful part, so it is asked for and kept.
  it("keeps the suggested fix and drops the write-up around it", () => {
    const { report, errors } = parseReport(
      JSON.stringify({
        summary: "s",
        findings: [
          {
            file: "src/a.ts",
            startLine: 10,
            endLine: 12,
            side: "RIGHT",
            severity: "high",
            category: "correctness",
            title: "Off by one",
            summary: "Runs one past the end.",
            background: "The loop walks the buffer.",
            problem: "It runs one past the end.",
            suggestedFix: "Use < instead of <=.",
            suggestedComment: "Could this be `<` rather than `<=`?",
            references: [],
          },
        ],
      }),
    );
    expect(errors).toEqual([]);
    expect(report?.findings[0]).not.toHaveProperty("problem");
    expect(report?.findings[0]).not.toHaveProperty("background");
    expect(report?.findings[0]?.suggestedFix).toBe("Use < instead of <=.");
    expect(report?.findings[0]?.suggestedComment).toBe("Could this be `<` rather than `<=`?");
  });

  it("takes a snake_case suggested fix, and treats a missing one as empty", () => {
    const { report } = parseReport(
      JSON.stringify({
        summary: "s",
        findings: [
          { ...complete, suggested_fix: "Hoist the call." },
          { ...complete, title: "No fix offered" },
        ],
      }),
    );
    expect(report?.findings[0]?.suggestedFix).toBe("Hoist the call.");
    expect(report?.findings[1]?.suggestedFix).toBe("");
  });

  it("accepts the documented envelope", () => {
    const { report, errors } = parseReport(
      JSON.stringify({ summary: "looks ok", findings: [complete] }),
    );
    expect(errors).toEqual([]);
    expect(report?.overview).toBe("looks ok");
    expect(report?.findings).toHaveLength(1);
    expect(report?.findings[0]?.startLine).toBe(4);
  });

  it("accepts a bare array of findings", () => {
    const { report } = parseReport(JSON.stringify([complete]));
    expect(report?.findings).toHaveLength(1);
  });

  it("accepts snake_case and `line` aliases", () => {
    const { report, errors } = parseReport(
      JSON.stringify({
        findings: [
          {
            path: "src/b.ts",
            line: 12,
            severity: "NIT",
            title: "x",
            suggested_comment: "c",
            suggested_fix: "f",
          },
        ],
      }),
    );
    expect(errors).toEqual([]);
    const finding = report?.findings[0];
    expect(finding?.file).toBe("src/b.ts");
    expect(finding?.startLine).toBe(12);
    expect(finding?.endLine).toBe(12);
    expect(finding?.severity).toBe("nit");
    expect(finding?.side).toBe("RIGHT");
  });

  it("straightens a backwards range instead of dropping the finding", () => {
    const { report } = parseReport(
      JSON.stringify({ findings: [{ ...complete, startLine: 9, endLine: 3 }] }),
    );
    expect(report?.findings[0]?.endLine).toBe(9);
  });

  it("keeps the good findings and reports the bad one", () => {
    const { report, errors } = parseReport(
      JSON.stringify({ findings: [complete, { file: "src/c.ts" }, complete] }),
    );
    expect(report?.findings).toHaveLength(2);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("finding 2 dropped");
  });

  it("reports malformed JSON and an unusable shape without throwing", () => {
    expect(parseReport("{ not json").report).toBeNull();
    expect(parseReport('{"summary":"x"}').report).toBeNull();
  });

  it("treats an empty findings array as a valid result", () => {
    const { report, errors } = parseReport(JSON.stringify({ summary: "clean", findings: [] }));
    expect(errors).toEqual([]);
    expect(report?.findings).toEqual([]);
  });
});

describe("parseReport overview", () => {
  it("keeps both parts of the overview as written, code blocks included", () => {
    const overview = "- **Sessions now expire.**";
    const overviewDetails = "- **Sessions now expire.**\n\n  ```ts\n  if (stale) return null;\n  ```";
    const { report, errors } = parseReport(
      JSON.stringify({ overview, overviewDetails, findings: [] }),
    );
    expect(errors).toEqual([]);
    expect(report?.overview).toBe(overview);
    expect(report?.overviewDetails).toBe(overviewDetails);
  });

  it("reads a report's old one-paragraph summary as its overview", () => {
    const { report } = parseReport(JSON.stringify({ summary: "clean", findings: [] }));
    expect(report?.overview).toBe("clean");
    expect(report?.overviewDetails).toBe("");
  });

  it("ignores the highlights a report from the previous version carries", () => {
    const { report, errors } = parseReport(
      JSON.stringify({ overview: "o", findings: [], highlights: [{ title: "t" }] }),
    );
    expect(errors).toEqual([]);
    expect(report).toEqual({ overview: "o", overviewDetails: "", findings: [] });
  });
});

describe("buildReviewPrompt", () => {
  const base = {
    repo: "acme/app",
    number: 7,
    title: "Add a thing",
    reviewId: "acme/app#7",
    findingsPath: ".bb/code-review/acme-app-7.json",
    skills: ["rob-review"],
    extraInstructions: "",
    headSha: "a804d164384ae76abbb816992b22b0fb4d7cd351",
    checkoutAtHead: true,
  };

  it("says the checkout is at the head commit only when it is", () => {
    expect(buildReviewPrompt(base)).toContain("Your checkout is at that same head commit");
    const offHead = buildReviewPrompt({ ...base, checkoutAtHead: false });
    expect(offHead).not.toContain("Your checkout is at that same head commit");
    expect(offHead).toContain("Your checkout could NOT be put on that commit");
  });

  it("names the review id, path, and every skill", () => {
    const prompt = buildReviewPrompt(base);
    expect(prompt).toContain("acme/app#7");
    expect(prompt).toContain(".bb/code-review/acme-app-7.json");
    expect(prompt).toContain("`rob-review` skill");
    expect(prompt).toContain(
      "bb code-review submit --review acme/app#7 --file .bb/code-review/acme-app-7.json",
    );
  });

  it("asks for an overview that quotes code and stays clear of findings", () => {
    const prompt = buildReviewPrompt(base);
    expect(prompt).toContain("## Write the overview");
    expect(prompt).toContain('"overview"');
    expect(prompt).toContain('"overviewDetails"');
    expect(prompt).toContain("**bold clause**");
    expect(prompt).toContain("Keep it to a screenful");
    expect(prompt).toContain("Problems belong in");
  });

  it("sends the agent to the plugin, never to gh", () => {
    // The agent sandbox cannot reach gh, and the plugin has already fetched
    // everything — so the prompt must not ask for a network round trip.
    const prompt = buildReviewPrompt(base);
    expect(prompt).toContain("bb code-review context --review acme/app#7");
    expect(prompt).toContain("bb code-review diff --review acme/app#7");
    expect(prompt).not.toContain("gh pr ");
    expect(prompt).toContain("you do NOT need `gh`");
  });

  it("pins the agent to the head commit the diff was fetched at", () => {
    expect(buildReviewPrompt(base)).toContain("a804d164384a");
  });

  it("keeps the blank lines that make it render as Markdown", () => {
    // Regression: a filter meant to drop conditional lines dropped every
    // paragraph break, collapsing the prompt into a wall of text.
    const prompt = buildReviewPrompt(base);
    expect(prompt).toContain("\n\n## 1. Read the change\n\n");
    expect(prompt).toContain("\n\n```json\n");
  });

  it("omits the extra-instructions block when it is empty", () => {
    expect(buildReviewPrompt(base)).not.toContain("\n\n\n");
    expect(buildReviewPrompt({ ...base, extraInstructions: "Never nit imports." })).toContain(
      "Never nit imports.",
    );
  });

  it("falls back to a generic review when no skills are configured", () => {
    const prompt = buildReviewPrompt({ ...base, skills: [] });
    expect(prompt).toContain("correctness bugs");
    expect(prompt).not.toContain("skill`");
  });
});

describe("parseStackEntries", () => {
  it("reads each stacked pull request's stack and position, and skips the rest", () => {
    const raw = JSON.stringify([{
      data: { repository: { pullRequests: { nodes: [
        { number: 4, stack: { number: 9 }, stackEntry: { position: 1 } },
        { number: 5, stack: null, stackEntry: null },
        null,
      ] } } },
    }]);
    expect([...parseStackEntries(raw)]).toEqual([[4, { number: 9, position: 1 }]]);
  });

  it("reads every page, so stacks past the first 100 open pull requests are kept", () => {
    const page = (number: number) => ({
      data: { repository: { pullRequests: { nodes: [
        { number, stack: { number: 9 }, stackEntry: { position: 1 } },
      ] } } },
    });
    const raw = JSON.stringify([page(200), page(50)]);
    expect([...parseStackEntries(raw).keys()]).toEqual([200, 50]);
  });
});

describe("groupIntoStacks", () => {
  const branch = (number: number, headRefName: string, baseRefName: string) =>
    ({ number, headRefName, baseRefName, stack: null });

  it("chains pull requests by base and head branch, top of the stack first", () => {
    expect(groupIntoStacks([branch(1, "a", "main"), branch(3, "c", "b"), branch(2, "b", "a")]))
      .toEqual([[3, 2, 1]]);
  });

  it("makes a lone pull request a stack of one", () => {
    expect(groupIntoStacks([branch(1, "a", "main"), branch(2, "b", "main")])).toEqual([[1], [2]]);
  });

  it("puts every branch of a fork in the same stack", () => {
    expect(groupIntoStacks([branch(1, "a", "main"), branch(2, "b", "a"), branch(3, "c", "a")]))
      .toEqual([[3, 2, 1]]);
  });

  it("does not lose branches based on each other in a loop", () => {
    expect(groupIntoStacks([branch(1, "a", "b"), branch(2, "b", "a")]).flat().sort()).toEqual([1, 2]);
  });

  it("takes GitHub's stack and its order over the branches", () => {
    const stacked = (number: number, position: number) =>
      ({ ...branch(number, `x${number}`, "main"), stack: { number: 7, position } });
    expect(groupIntoStacks([stacked(5, 1), stacked(6, 3), stacked(4, 2), branch(8, "z", "main")]))
      .toEqual([[6, 4, 5], [8]]);
  });
});

describe("filterPullRequests", () => {
  const context = { viewer: "robennals", myTeams: ["acme/core", "acme/infra"] };
  const direct = pr({ number: 1, reviewRequests: [{ login: "robennals", teamSlug: null }] });
  const viaTeam = pr({ number: 2, reviewRequests: [{ login: null, teamSlug: "acme/core" }] });
  const otherTeam = pr({ number: 3, reviewRequests: [{ login: null, teamSlug: "acme/design" }] });
  const nobody = pr({ number: 4 });
  const all = [direct, viaTeam, otherTeam, nobody];

  it("separates a direct request from a team request", () => {
    // This is the distinction GitHub's own `review-requested:@me` collapses.
    expect(filterPullRequests(all, { kind: "mine" }, context).map((p) => p.number)).toEqual([1]);
    expect(filterPullRequests(all, { kind: "my-teams" }, context).map((p) => p.number)).toEqual([2]);
  });

  it("filters to one chosen team", () => {
    expect(
      filterPullRequests(all, { kind: "team", teamSlug: "acme/design" }, context).map((p) => p.number),
    ).toEqual([3]);
  });

  it("matches logins and team slugs case-insensitively", () => {
    const shouty = pr({ number: 5, reviewRequests: [{ login: "RobEnnals", teamSlug: null }] });
    expect(filterPullRequests([shouty], { kind: "mine" }, context)).toHaveLength(1);
  });

  // The thread cleanup keys off this: GitHub clears the request when you
  // submit, and either kind of request counts as "still waiting on you".
  it("counts a direct or a team request as awaiting the viewer", () => {
    expect(awaitsReviewFrom(direct, context)).toBe(true);
    expect(awaitsReviewFrom(viaTeam, context)).toBe(true);
    expect(awaitsReviewFrom(otherTeam, context)).toBe(false);
    expect(awaitsReviewFrom(nobody, context)).toBe(false);
  });

  it("passes everything through for `all`", () => {
    expect(filterPullRequests(all, { kind: "all" }, context)).toHaveLength(4);
  });

  it("leaves out your own pull requests, under every filter", () => {
    // You cannot review your own PR — GitHub refuses a self-review — so it is
    // never something this list should be offering.
    const own = pr({
      number: 9,
      author: "robennals",
      reviewRequests: [
        { login: "robennals", teamSlug: null },
        { login: null, teamSlug: "acme/core" },
      ],
    });
    const withOwn = [...all, own];
    for (const filter of [
      { kind: "all" as const },
      { kind: "mine" as const },
      { kind: "my-teams" as const },
      { kind: "team" as const, teamSlug: "acme/core" },
    ]) {
      expect(filterPullRequests(withOwn, filter, context).map((entry) => entry.number)).not.toContain(
        9,
      );
    }
  });

  it("matches your login case-insensitively when excluding", () => {
    const own = pr({ number: 10, author: "RobEnnals" });
    expect(filterPullRequests([own], { kind: "all" }, context)).toEqual([]);
  });

  it("shows only your own pull requests under `authored`", () => {
    const own = pr({ number: 9, author: "robennals" });
    const theirs = pr({ number: 12, author: "dan" });
    expect(
      filterPullRequests([...all, own, theirs], { kind: "authored" }, context).map(
        (entry) => entry.number,
      ),
    ).toEqual([9]);
  });

  it("matches your login case-insensitively under `authored` too", () => {
    const own = pr({ number: 13, author: "RobEnnals" });
    expect(filterPullRequests([own], { kind: "authored" }, context)).toHaveLength(1);
  });

  it("keeps `authored` and `mine` apart", () => {
    // A review requested from you on someone else's PR, and your own PR with
    // no request: neither filter should catch the other's.
    const requested = pr({
      number: 14,
      author: "dan",
      reviewRequests: [{ login: "robennals", teamSlug: null }],
    });
    const own = pr({ number: 15, author: "robennals" });
    const both = [requested, own];
    expect(filterPullRequests(both, { kind: "mine" }, context).map((e) => e.number)).toEqual([14]);
    expect(filterPullRequests(both, { kind: "authored" }, context).map((e) => e.number)).toEqual([
      15,
    ]);
  });

  it("keeps other people's pull requests", () => {
    const theirs = pr({ number: 11, author: "dan" });
    expect(filterPullRequests([theirs], { kind: "all" }, context)).toHaveLength(1);
  });
});

describe("parsePullRequests", () => {
  it("reads gh's User and Team review-request shapes", () => {
    const [parsed] = parsePullRequests(
      JSON.stringify([
        {
          number: 5801,
          title: "fix",
          author: { login: "dan" },
          additions: 3,
          reviewRequests: [
            { __typename: "Team", name: "psi-committers", slug: "acme/psi-committers" },
            { __typename: "User", login: "robennals" },
          ],
          labels: [{ name: "bug" }],
        },
      ]),
      "acme/app",
    );
    expect(parsed?.repo).toBe("acme/app");
    expect(parsed?.additions).toBe(3);
    expect(parsed?.labels).toEqual(["bug"]);
    expect(parsed?.reviewRequests).toEqual([
      { login: null, teamSlug: "acme/psi-committers" },
      { login: "robennals", teamSlug: null },
    ]);
  });

  it("skips entries with no number rather than throwing", () => {
    expect(parsePullRequests(JSON.stringify([{ title: "junk" }]), "acme/app")).toEqual([]);
  });
});

describe("splitUnifiedDiff", () => {
  const diff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "index 111..222 100644",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1 +1 @@",
    "-old",
    "+new",
    "diff --git a/src/b.ts b/src/b.ts",
    "--- a/src/b.ts",
    "+++ b/src/b.ts",
    "@@ -1 +1 @@",
    "-x",
    "+y",
  ].join("\n");

  it("returns one self-contained patch per file", () => {
    const files = splitUnifiedDiff(diff);
    expect(files.map((file) => file.path)).toEqual(["src/a.ts", "src/b.ts"]);
    expect(files[0]?.patch).toContain("+new");
    expect(files[0]?.patch).not.toContain("+y");
    expect(files[1]?.patch.startsWith("diff --git")).toBe(true);
  });

  it("uses the b-side path so a rename reads as its new name", () => {
    const renamed = "diff --git a/old.ts b/new.ts\n--- a/old.ts\n+++ b/new.ts\n";
    expect(splitUnifiedDiff(renamed)[0]?.path).toBe("new.ts");
  });

  it("returns nothing for an empty diff", () => {
    expect(splitUnifiedDiff("")).toEqual([]);
  });
});

describe("isDiffTooLarge", () => {
  it("recognises GitHub refusing a diff over its size limits", () => {
    const refused = new Error(
      "gh pr diff 293 failed: could not find pull request diff: HTTP 406: Sorry, the diff " +
        "exceeded the maximum number of files (300). PullRequest.diff too_large",
    );
    expect(isDiffTooLarge(refused)).toBe(true);
    expect(isDiffTooLarge("Sorry, the diff exceeded the maximum number of lines (20000)")).toBe(true);
  });

  it("leaves every other failure alone", () => {
    expect(isDiffTooLarge(new Error("gh pr diff 7 failed: HTTP 404: Not Found"))).toBe(false);
    expect(isDiffTooLarge(new Error("network is unreachable"))).toBe(false);
  });
});

describe("diffFromPrFiles", () => {
  it("rebuilds a diff that splits back into the same files", () => {
    const diff = diffFromPrFiles([
      { filename: "src/a.ts", status: "modified", patch: "@@ -1 +1 @@\n-old\n+new" },
      { filename: "src/b.ts", status: "added", patch: "@@ -0,0 +1 @@\n+fresh" },
      { filename: "src/c.ts", status: "removed", patch: "@@ -1 +0,0 @@\n-gone" },
    ]);
    const files = splitUnifiedDiff(diff);
    expect(files.map((file) => file.path)).toEqual(["src/a.ts", "src/b.ts", "src/c.ts"]);
    expect(files[0]?.patch).toContain("--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@");
    expect(files[0]?.patch).not.toContain("+fresh");
    expect(files[1]?.patch).toContain("--- /dev/null\n+++ b/src/b.ts");
    expect(files[2]?.patch).toContain("--- a/src/c.ts\n+++ /dev/null");
  });

  it("keeps a rename's old path and a patchless file's header", () => {
    const files = splitUnifiedDiff(
      diffFromPrFiles([
        { filename: "new.ts", previous_filename: "old.ts", status: "renamed", patch: "@@ -1 +1 @@\n-a\n+b" },
        { filename: "logo.png", status: "modified" },
      ]),
    );
    expect(files.map((file) => file.path)).toEqual(["new.ts", "logo.png"]);
    expect(files[0]?.patch).toContain("rename from old.ts\nrename to new.ts\n--- a/old.ts");
    expect(files[1]?.patch).toBe("diff --git a/logo.png b/logo.png");
  });
});

describe("parseJsonLines", () => {
  it("parses one JSON value per line and skips blank lines", () => {
    expect(parseJsonLines('{"a":1}\n\n{"a":2}\n')).toEqual([{ a: 1 }, { a: 2 }]);
  });
});

describe("settings parsing", () => {
  it("takes repos one per line, comma separated, or as URLs", () => {
    expect(parseRepoList("acme/app\nhttps://github.com/acme/lib.git, acme/app")).toEqual([
      "acme/app",
      "acme/lib",
    ]);
  });

  it("drops entries that are not owner/repo", () => {
    expect(parseRepoList("acme/app\nnot-a-repo\n")).toEqual(["acme/app"]);
  });

  it("takes skills one per line and tolerates a leading slash", () => {
    expect(parseSkillList("/code-review\nrob-review\ncode-review")).toEqual([
      "code-review",
      "rob-review",
    ]);
  });
});

describe("buildPostCommentArgs", () => {
  const base = {
    repo: "acme/app",
    number: 7,
    body: "Please fix this.",
    headSha: "abc123",
    file: "src/a.ts",
    side: "RIGHT" as const,
  };

  it("anchors a multi-line finding with start_line before line", () => {
    const argv = buildPostCommentArgs({
      ...base, startLine: 10, endLine: 12, kind: "line",
    });
    expect(argv).toContain("repos/acme/app/pulls/7/comments");
    // `line` is the LAST line of the range; `start_line` the first.
    expect(argv).toContain("line=12");
    expect(argv).toContain("start_line=10");
    expect(argv).toContain("start_side=RIGHT");
    expect(argv).toContain("commit_id=abc123");
  });

  it("omits start_line for a single line, which GitHub rejects otherwise", () => {
    const argv = buildPostCommentArgs({
      ...base, startLine: 10, endLine: 10, kind: "line",
    });
    expect(argv).toContain("line=10");
    expect(argv.some((arg) => arg.startsWith("start_line="))).toBe(false);
  });

  it("treats a null endLine as a single line", () => {
    const argv = buildPostCommentArgs({ ...base, startLine: 4, endLine: null, kind: "line" });
    expect(argv).toContain("line=4");
    expect(argv.some((arg) => arg.startsWith("start_line="))).toBe(false);
  });

  it("attaches to the file when there is no line anchor", () => {
    // GitHub takes a file-level comment for any file in the pull request, and
    // shows it against that file rather than at the bottom of the thread.
    const argv = buildPostCommentArgs({
      ...base, startLine: null, endLine: null, kind: "line",
    });
    expect(argv).toContain("repos/acme/app/pulls/7/comments");
    expect(argv).toContain("subject_type=file");
    expect(argv).toContain("path=src/a.ts");
    expect(argv.some((arg) => arg.startsWith("line="))).toBe(false);
  });

  it("attaches to the file when asked to, even with line anchors", () => {
    const argv = buildPostCommentArgs({ ...base, startLine: 10, endLine: 12, kind: "file" });
    expect(argv).toContain("subject_type=file");
    expect(argv).toContain("repos/acme/app/pulls/7/comments");
    expect(argv.some((arg) => arg.startsWith("line="))).toBe(false);
  });

  it("uses a plain pull request comment only when asked", () => {
    const argv = buildPostCommentArgs({
      ...base, startLine: 10, endLine: 12, kind: "pull-request",
    });
    expect(argv).toContain("repos/acme/app/issues/7/comments");
    expect(argv.some((arg) => arg.startsWith("path="))).toBe(false);
  });


  it("passes the body as a single -f argument so newlines survive", () => {
    const argv = buildPostCommentArgs({
      ...base, body: "line one\nline two", startLine: null, endLine: null, kind: "pull-request",
    });
    expect(argv).toContain("body=line one\nline two");
  });
});

describe("formatContext", () => {
  const snapshot = {
    title: "Add a thing",
    body: "Why this change exists.",
    author: "dan",
    state: "OPEN",
    isDraft: false,
    baseRefName: "main",
    headRefName: "feature",
    headSha: "sha7",
    comments: [
      { author: "kim", body: "Looks good to me.", createdAt: "", file: null, line: null },
    ],
    reviewComments: [
      { author: "sam", body: "This bound is off.", createdAt: "", file: "src/a.ts", line: 11 },
    ],
    files: [{ path: "src/a.ts", additions: 3, deletions: 1 }],
  };

  it("gives the agent the description, both kinds of comment, and the file list", () => {
    const text = formatContext("acme/app#7", snapshot);
    expect(text).toContain("# acme/app#7 — Add a thing");
    expect(text).toContain("Why this change exists.");
    expect(text).toContain("Looks good to me.");
    // An inline review comment must say where it was left, or it is unusable.
    expect(text).toContain("sam on src/a.ts:11");
    expect(text).toContain("This bound is off.");
    expect(text).toContain("- src/a.ts (+3 −1)");
    expect(text).toContain("Head commit: sha7");
  });

  it("says so rather than printing an empty section for a bare PR", () => {
    const text = formatContext("acme/app#7", {
      ...snapshot,
      body: "",
      comments: [],
      reviewComments: [],
      files: [],
    });
    expect(text).toContain("(no description)");
    expect(text).not.toContain("## Discussion");
    expect(text).not.toContain("## Existing review comments");
  });
});

describe("parsePrSnapshot", () => {
  it("reads gh pr view's shape", () => {
    const snapshot = parsePrSnapshot(
      JSON.stringify({
        title: "Add a thing",
        body: "b",
        author: { login: "dan" },
        state: "OPEN",
        isDraft: true,
        baseRefName: "main",
        headRefName: "feature",
        headRefOid: "sha7",
        comments: [{ author: { login: "kim" }, body: "hi", createdAt: "2026-01-01" }],
        files: [{ path: "src/a.ts", additions: 3, deletions: 1 }],
      }),
    );
    expect(snapshot.author).toBe("dan");
    expect(snapshot.headSha).toBe("sha7");
    expect(snapshot.isDraft).toBe(true);
    expect(snapshot.comments[0]).toEqual({
      author: "kim",
      body: "hi",
      createdAt: "2026-01-01",
      file: null,
      line: null,
    });
    expect(snapshot.files).toEqual([{ path: "src/a.ts", additions: 3, deletions: 1 }]);
  });

  it("survives a PR with no body, comments, or files", () => {
    const snapshot = parsePrSnapshot(JSON.stringify({ title: "t" }));
    expect(snapshot.body).toBe("");
    expect(snapshot.comments).toEqual([]);
    expect(snapshot.files).toEqual([]);
  });
});

describe("parseReviewComments", () => {
  it("reads the REST shape, including the user/login nesting", () => {
    const comments = parseReviewComments(
      JSON.stringify([
        { path: "src/a.ts", line: 11, user: { login: "sam" }, body: "off by one", created_at: "x" },
      ]),
    );
    expect(comments).toEqual([
      { author: "sam", body: "off by one", createdAt: "x", file: "src/a.ts", line: 11 },
    ]);
  });

  it("falls back to original_line for a comment on an outdated diff", () => {
    const [comment] = parseReviewComments(
      JSON.stringify([{ path: "src/a.ts", original_line: 4, user: { login: "sam" }, body: "b" }]),
    );
    expect(comment?.line).toBe(4);
  });

  it("returns nothing for a repo that answers with an object", () => {
    expect(parseReviewComments(JSON.stringify({ message: "Not Found" }))).toEqual([]);
  });
});

describe("formatFileList", () => {
  it("gives one runnable command per file", () => {
    const text = formatFileList("acme/app#7", [
      { path: "src/a.ts", patch: "" },
      { path: "src/b.ts", patch: "" },
    ]);
    expect(text).toContain("too large");
    expect(text).toContain("bb code-review diff --review acme/app#7 --file src/a.ts");
    expect(text).toContain("bb code-review diff --review acme/app#7 --file src/b.ts");
  });
});

describe("resolveCitedPath", () => {
  const paths = [
    "e2e-tests/tests/login.spec.ts",
    "e2e-tests/fixtures/account.ts",
    "server/login.spec.ts",
  ];

  it("expands a bare filename to the PR's path when it is unambiguous", () => {
    expect(resolveCitedPath("account.ts", paths)).toBe("e2e-tests/fixtures/account.ts");
  });

  it("leaves an ambiguous filename alone rather than guessing", () => {
    // Two files end in login.spec.ts; picking one would be a coin flip.
    expect(resolveCitedPath("login.spec.ts", paths)).toBe("login.spec.ts");
  });

  it("passes an exact path through untouched", () => {
    expect(resolveCitedPath("server/login.spec.ts", paths)).toBe("server/login.spec.ts");
  });

  it("leaves a path the PR does not touch alone", () => {
    expect(resolveCitedPath("src/elsewhere.ts", paths)).toBe("src/elsewhere.ts");
  });

  it("expands a partial path, not just a basename", () => {
    expect(resolveCitedPath("tests/login.spec.ts", paths)).toBe("e2e-tests/tests/login.spec.ts");
  });

  it("does nothing when the PR's file list is unknown", () => {
    expect(resolveCitedPath("account.ts", [])).toBe("account.ts");
  });

  it("falls back to the repo tree for code the PR does not touch", () => {
    // Reviews cite supporting code constantly; it is usually outside the diff.
    expect(
      resolveCitedPath("commentslider-skip-vote.spec.ts", paths, [
        "e2e-tests/tests/commentslider-skip-vote.spec.ts",
        "docs/notes.md",
      ]),
    ).toBe("e2e-tests/tests/commentslider-skip-vote.spec.ts");
  });

  it("prefers the PR's own file over an identically named one elsewhere", () => {
    expect(
      resolveCitedPath("account.ts", paths, ["vendor/account.ts", "other/account.ts"]),
    ).toBe("e2e-tests/fixtures/account.ts");
  });

  it("still refuses to guess when the tree is ambiguous too", () => {
    expect(resolveCitedPath("thing.ts", [], ["a/thing.ts", "b/thing.ts"])).toBe("thing.ts");
  });
});

describe("needsPathResolution", () => {
  it("is false for a path the PR already contains", () => {
    expect(needsPathResolution("src/a.ts", ["src/a.ts"])).toBe(false);
  });

  it("is true for anything else, so the tree gets consulted", () => {
    expect(needsPathResolution("a.ts", ["src/a.ts"])).toBe(true);
  });
});

describe("describeGitHubError", () => {
  it("surfaces the reason GitHub gave, not just the status line", () => {
    // The bug this exists for: a 422 reported as "Validation Failed (HTTP 422)"
    // hid "one pending review per pull request", which is the whole answer.
    const body = JSON.stringify({
      message: "Validation Failed",
      errors: [
        {
          resource: "PullRequestReview",
          code: "custom",
          field: "user_id",
          message: "user_id can only have one pending review per pull request",
        },
      ],
    });
    expect(describeGitHubError(body, "gh: Validation Failed (HTTP 422)")).toBe(
      "Validation Failed — user_id can only have one pending review per pull request",
    );
  });

  it("falls back to a field/code pair when there is no message", () => {
    const body = JSON.stringify({
      message: "Validation Failed",
      errors: [{ field: "line", code: "invalid" }],
    });
    expect(describeGitHubError(body, "x")).toBe("Validation Failed — line invalid");
  });

  it("uses stderr when the body is not JSON", () => {
    expect(describeGitHubError("not json", "gh: connection refused")).toBe(
      "gh: connection refused",
    );
  });

  it("uses stderr when the body carries nothing useful", () => {
    expect(describeGitHubError(JSON.stringify({ ok: true }), "gh: boom")).toBe("gh: boom");
  });

  it("handles a bare message with no errors array", () => {
    expect(describeGitHubError(JSON.stringify({ message: "Not Found" }), "gh: 404")).toBe(
      "Not Found",
    );
  });
});

describe("diffHunkRanges", () => {
  const patch = [
    "diff --git a/x.ts b/x.ts",
    "@@ -100,10 +120,18 @@ context",
    " unchanged",
    "@@ -140,4 +143,5 @@ context",
    " unchanged",
  ].join("\n");

  it("reads the new-file ranges for the right side", () => {
    expect(diffHunkRanges(patch, "RIGHT")).toEqual([
      { start: 120, end: 137 },
      { start: 143, end: 147 },
    ]);
  });

  it("reads the old-file ranges for the left side", () => {
    expect(diffHunkRanges(patch, "LEFT")).toEqual([
      { start: 100, end: 109 },
      { start: 140, end: 143 },
    ]);
  });

  it("treats a hunk with no count as one line", () => {
    expect(diffHunkRanges("@@ -1 +5 @@", "RIGHT")).toEqual([{ start: 5, end: 5 }]);
  });

  it("returns nothing for a patch with no hunks", () => {
    expect(diffHunkRanges("diff --git a/x b/x\n", "RIGHT")).toEqual([]);
  });
});

describe("resolvePostAnchor", () => {
  // The real case: hunks end at 137, the finding says 137-139.
  const ranges = [
    { start: 120, end: 137 },
    { start: 143, end: 147 },
  ];

  it("narrows a range that overhangs the diff to the part inside it", () => {
    expect(resolvePostAnchor({ startLine: 137, endLine: 139 }, ranges)).toEqual({
      kind: "line",
      line: 137,
      startLine: null,
      adjusted: true,
    });
  });

  it("keeps a range that fits entirely inside a hunk", () => {
    expect(resolvePostAnchor({ startLine: 130, endLine: 135 }, ranges)).toEqual({
      kind: "line",
      line: 135,
      startLine: 130,
      adjusted: false,
    });
  });

  it("anchors a single line without a start", () => {
    expect(resolvePostAnchor({ startLine: 130, endLine: 130 }, ranges)).toEqual({
      kind: "line",
      line: 130,
      startLine: null,
      adjusted: false,
    });
  });

  it("does not span a gap between hunks", () => {
    // 138-142 are absent, so a 135-145 range must not claim to cover them.
    const anchor = resolvePostAnchor({ startLine: 135, endLine: 145 }, ranges);
    expect(anchor?.line).toBe(145);
    expect(anchor?.startLine).toBe(143);
    expect(anchor?.adjusted).toBe(true);
  });

  it("falls back to the file when no part of the range is in the diff", () => {
    // GitHub refuses a line outside a hunk even when the file is in the diff,
    // so the file itself is the closest place the comment can go.
    expect(resolvePostAnchor({ startLine: 200, endLine: 210 }, ranges)).toEqual({
      kind: "file",
      line: null,
      startLine: null,
      adjusted: false,
    });
  });

  it("falls back to the file when the finding has no line anchor", () => {
    expect(resolvePostAnchor({ startLine: null, endLine: null }, ranges).kind).toBe("file");
  });

  it("falls back to the pull request only when the file is not in it", () => {
    expect(resolvePostAnchor({ startLine: 200, endLine: 210 }, ranges, false).kind).toBe(
      "pull-request",
    );
    expect(resolvePostAnchor({ startLine: null, endLine: null }, [], false).kind).toBe(
      "pull-request",
    );
  });

  it("trusts the finding when the diff is unknown", () => {
    expect(resolvePostAnchor({ startLine: 5, endLine: 8 }, [])).toEqual({
      kind: "line",
      line: 8,
      startLine: 5,
      adjusted: false,
    });
  });
});

describe("buildFileContextBlock", () => {
  const base = {
    file: "e2e-tests/fixtures/account.ts",
    blobUrl: "https://github.com/o/r/blob/sha/e2e-tests/fixtures/account.ts#L59",
    firstLine: 57,
    lines: ["        }", "", "        await expect(menu).toContainText(key);", "    }"],
  };

  it("links the location and quotes only the cited line", () => {
    const block = buildFileContextBlock({ ...base, startLine: 59, endLine: 59 });
    expect(block).toBe(
      "[`e2e-tests/fixtures/account.ts:59`](https://github.com/o/r/blob/sha/e2e-tests/fixtures/account.ts#L59)\n" +
        "\n```ts\n        await expect(menu).toContainText(key);\n```",
    );
  });

  it("quotes a whole range and labels it as one", () => {
    const block = buildFileContextBlock({ ...base, startLine: 58, endLine: 59 });
    expect(block).toContain("`e2e-tests/fixtures/account.ts:58-59`");
    expect(block).toContain("\n\n        await expect(menu).toContainText(key);\n```");
  });

  it("uses the file extension as the fence language", () => {
    expect(buildFileContextBlock({ ...base, file: "a/b.py", startLine: 59, endLine: 59 })).toContain(
      "```py",
    );
    // An implausible extension must not become a bogus language tag.
    expect(
      buildFileContextBlock({ ...base, file: "Makefile", startLine: 59, endLine: 59 }),
    ).toContain("```\n");
  });

  it("falls back to just the link when there is no code", () => {
    expect(buildFileContextBlock({ ...base, startLine: 59, endLine: 59, lines: [] })).toBe(
      "[`e2e-tests/fixtures/account.ts:59`](https://github.com/o/r/blob/sha/e2e-tests/fixtures/account.ts#L59)",
    );
  });

  it("falls back to just the link when there is no line anchor", () => {
    const block = buildFileContextBlock({ ...base, startLine: null, endLine: null });
    expect(block).toBe(
      "[`e2e-tests/fixtures/account.ts`](https://github.com/o/r/blob/sha/e2e-tests/fixtures/account.ts#L59)",
    );
  });

  it("does not run past the end of the window it was given", () => {
    const block = buildFileContextBlock({ ...base, startLine: 59, endLine: 200 });
    expect(block.split("\n").filter((line) => line.startsWith("        ")).length).toBeLessThan(4);
  });
});

describe("githubBlobUrl", () => {
  const base = { repo: "o/r", sha: "abc123", file: "src/a b.ts" };

  it("highlights a single line", () => {
    expect(githubBlobUrl({ ...base, startLine: 5, endLine: 5 })).toBe(
      "https://github.com/o/r/blob/abc123/src/a%20b.ts#L5",
    );
  });

  it("highlights a range", () => {
    expect(githubBlobUrl({ ...base, startLine: 5, endLine: 9 })).toBe(
      "https://github.com/o/r/blob/abc123/src/a%20b.ts#L5-L9",
    );
  });

  it("omits the fragment with no line", () => {
    expect(githubBlobUrl({ ...base, startLine: null, endLine: null })).toBe(
      "https://github.com/o/r/blob/abc123/src/a%20b.ts",
    );
  });

  it("keeps directory separators unencoded", () => {
    expect(githubBlobUrl({ ...base, file: "a/b/c.ts", startLine: null, endLine: null })).toContain(
      "/blob/abc123/a/b/c.ts",
    );
  });
});

// The comment is the only field the PR author ever sees, so how to write one
// travels with every review the plugin starts, on any repo.
describe("the comment style the prompt asks for", () => {
  const prompt = buildReviewPrompt({
    repo: "acme/app",
    number: 7,
    title: "Add a thing",
    reviewId: "acme/app#7",
    findingsPath: ".bb/code-review/acme-app-7.json",
    skills: [],
    extraInstructions: "",
    headSha: "sha7",
    checkoutAtHead: true,
  });

  it("asks for a short comment by default and a numbered path only when earned", () => {
    expect(prompt).toContain("Default to two or three sentences");
    expect(prompt).toContain("could not get there from the diff alone");
  });

  it("keeps real symbol names while ruling out unnamed abstractions", () => {
    expect(prompt).toContain("Name real symbols and paths");
    expect(prompt).toContain("the instance snapshot");
  });

  it("asks rather than pronounces, and drops the preamble", () => {
    expect(prompt).toContain("Ask, do not pronounce");
    expect(prompt).toContain("No preamble");
  });

  it("says the comment cannot lean on another field, because there is not one", () => {
    expect(prompt).toContain("stand on its own");
    expect(prompt).toContain("no other prose field");
  });

  // Context is code the reader can open, not a paragraph describing it.
  it("asks for supporting code as references with a one-line note each", () => {
    expect(prompt).toContain("Point at the code that backs it up");
    expect(prompt).toContain("one line");
    expect(prompt).toContain("Leave out anything the reader would not open");
  });
});

describe("patchLineChanges", () => {
  const patch = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1,4 +1,5 @@",
    " const a = 1;",
    "-const b = 2;",
    "-const c = 3;",
    "+const b = 20;",
    "+const c = 30;",
    "+const d = 40;",
    " const e = 5;",
  ].join("\n");

  it("reports which new-file lines the patch added", () => {
    expect(patchLineChanges(patch).added).toEqual([2, 3, 4]);
  });

  it("anchors deleted lines to the new-file line they followed", () => {
    // They sat after line 1 and are not in the new file at all, so this is the
    // only way the panel can show them beside the code that replaced them.
    expect(patchLineChanges(patch).removals).toEqual([
      { afterLine: 1, lines: ["const b = 2;", "const c = 3;"] },
    ]);
  });

  it("does not read the +++ header as an added line", () => {
    // The preamble's `+++ b/file` and `--- a/file` are not content.
    expect(patchLineChanges(patch).added).not.toContain(1);
  });

  it("keeps counting across several hunks", () => {
    const twoHunks = [
      "@@ -1,2 +1,2 @@",
      " one",
      "+two",
      "@@ -50,2 +50,3 @@",
      " fifty",
      "+fifty one",
    ].join("\n");
    expect(patchLineChanges(twoHunks).added).toEqual([2, 51]);
  });

  it("handles a deletion at the very start of a hunk", () => {
    const patch = ["@@ -1,2 +1,1 @@", "-gone", " kept"].join("\n");
    expect(patchLineChanges(patch).removals).toEqual([{ afterLine: 0, lines: ["gone"] }]);
    expect(patchLineChanges(patch).added).toEqual([]);
  });

  it("ignores the no-newline marker", () => {
    const patch = ["@@ -1 +1 @@", "-old", "+new", "\\ No newline at end of file"].join("\n");
    expect(patchLineChanges(patch)).toEqual({
      added: [1],
      removals: [{ afterLine: 0, lines: ["old"] }],
    });
  });
});

describe("reviewTabFor", () => {
  it("builds the tab under the id BB gives it when opened with no params", () => {
    expect(reviewTabFor("code-review")).toEqual({
      id: "plugin-panel:code-review%3Areview%3A:none",
      kind: "plugin-panel",
      pluginId: "code-review",
      actionId: "review",
      title: "Code review",
      paramsJson: null,
    });
  });
});

describe("parseAnswer", () => {
  it("takes an answer with optional revisions", () => {
    expect(parseAnswer(JSON.stringify({ answer: " Yes. ", suggestedFix: "" }))).toEqual({
      answer: { answer: "Yes.", suggestedFix: "" },
      error: null,
    });
  });

  it("requires the answer itself", () => {
    expect(parseAnswer(JSON.stringify({ summary: "x" })).error).toContain("answer");
  });

  it("refuses an empty replacement comment, which could never be posted", () => {
    expect(parseAnswer(JSON.stringify({ answer: "a", suggestedComment: "  " })).answer).toBeNull();
  });

  it("says when the file is not JSON", () => {
    expect(parseAnswer("{").error).toMatch(/not valid JSON/);
  });
});

describe("buildFindingQuestion", () => {
  const finding = {
    id: "f1",
    file: "src/a.ts",
    startLine: 10,
    endLine: 12,
    title: "Off by one",
    summary: "",
    suggestedFix: "Use <.",
    suggestedComment: "Line one\nLine two",
  };

  it("names the question and where to write the answer", () => {
    const text = buildFindingQuestion({
      reviewId: "acme/app#7",
      finding,
      question: "Why?",
      questionId: "q1",
      answerPath: ".bb/code-review/answers/q1.json",
    });
    expect(text).toContain("bb code-review answer --question q1 --file .bb/code-review/answers/q1.json");
    expect(text).toContain("> Line one\n> Line two");
    expect(text).toContain("> Use <.");
    expect(text).toContain("(id `f1`)");
    expect(text).toContain("bb code-review edit --review acme/app#7");
    // An empty summary is not quoted as an empty block.
    expect(text).not.toContain("Summary:");
  });
});

describe("parseReportEdit", () => {
  it("normalises added findings the way a report's are", () => {
    const { edit } = parseReportEdit(
      JSON.stringify({ add: [{ path: "src/a.ts", line: 3, title: "T", comment: "C" }] }),
    );
    expect(edit?.add[0]).toMatchObject({ file: "src/a.ts", startLine: 3, suggestedComment: "C" });
    expect(edit?.update).toEqual([]);
  });

  it("rejects the whole edit when one added finding is malformed", () => {
    const { edit, errors } = parseReportEdit(
      JSON.stringify({ add: [{ file: "src/a.ts", title: "no comment" }] }),
    );
    expect(edit).toBeNull();
    expect(errors[0]).toMatch(/^add\.0\.suggestedComment/);
  });

  it("requires an id on every update", () => {
    expect(parseReportEdit(JSON.stringify({ update: [{ title: "x" }] })).errors[0]).toContain(
      "update.0.id",
    );
  });
});
