import { createHash } from "node:crypto";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, vi } from "vitest";
import plugin, { type FindingDto, type ReviewDto } from "./server";

const REPO = "acme/app";
const REVIEW_ID = `${REPO}#7`;

const FINDING = {
  file: "src/a.ts",
  startLine: 10,
  endLine: 12,
  side: "RIGHT",
  severity: "high",
  category: "correctness",
  title: "Off by one",
  suggestedFix: "Use < instead of <=.",
  suggestedComment: "Please fix the bound here.",
};

const PR = {
  number: 7,
  title: "Add a thing",
  author: { login: "dan" },
  url: "https://github.com/acme/app/pull/7",
  updatedAt: "2026-01-02T00:00:00Z",
  isDraft: false,
  additions: 3,
  deletions: 1,
  changedFiles: 1,
  headRefOid: "sha7",
  baseRefName: "main",
  headRefName: "feature",
  labels: [],
  reviewRequests: [{ __typename: "User", login: "robennals" }],
};

interface ShellCall {
  file: string;
  args: string[];
  stdin?: string;
}

/** The parts of a spawn call these tests assert on. */
interface SpawnRecord {
  prompt: string;
  projectId: string;
  title: string;
  parentThreadId: string | null;
  visibility: string | null;
  providerId: string | null;
  model: string | null;
  reasoningLevel: string | null;
  serviceTier: string | null;
  environment: unknown;
}

/**
 * A fake host with gh, the file the agent "wrote", and thread spawning all
 * driven from the test. gh answers by matching the leading argv, so each test
 * only stubs the calls it cares about and an unexpected call fails loudly.
 */
async function makeHost(
  options: {
    files?: Record<string, string>;
    prs?: unknown[];
    ghOverrides?: Record<string, string>;
    ghMissing?: boolean;
    /** argv prefix -> the message that gh call should fail with. */
    ghFailures?: Record<string, string>;
    spawnError?: string;
    /** What BB reports as the project's default model and settings. */
    projectDefaultModel?: {
      providerId: string;
      model: string;
      reasoningLevel: "high";
      serviceTier: "default";
      permissionMode: "auto";
    };
    /** Thread ids `threads.get` should report as gone. */
    missingThreadIds?: string[];
    /** Thread ids BB should report as archived, both on get and in the project listing. */
    archivedThreadIds?: string[];
    /** Thread ids BB hides from its sidebar, and so leaves out of a listing that does not ask for them. */
    hiddenThreadIds?: string[];
    /** Makes the bulk `threads.list` lookup of archived threads fail with this message. */
    archivedListError?: string;
    /** Makes `threads.archive` fail with this message. */
    archiveError?: string;
    /** How many leading `tabs.update` calls reject with a revision conflict. */
    tabUpdateConflicts?: number;
    /** A local checkout of the repo that BB lists as the project's source. */
    projectSource?: string;
  } = {},
) {
  const calls: ShellCall[] = [];
  const spawned: SpawnRecord[] = [];
  const sent: Array<{ threadId: string; text: string; mode: string }> = [];
  /** Messages waiting in each thread's queue, as `queuedMessages.list` reports them. */
  const queued = new Map<string, unknown[]>();
  /** What `threads.get` reports as each thread's status; idle unless set. */
  const threadStatus = new Map<string, "idle" | "active">();
  const archived: string[] = [];
  const files = options.files ?? {};
  /** Mutable, so a test can break a gh call after the review has already run. */
  const failures: Record<string, string> = { ...options.ghFailures };

  /** A stub is a fixed answer, or a function when a test needs it to change. */
  const gh: Record<string, string | (() => string)> = {
    "--version": "gh version 2.83.1",
    "auth status": "Logged in",
    "auth token": "gho_x",
    "api user": JSON.stringify({ login: "robennals" }),
    "api --paginate": "acme/core\nacme/infra",
    "pr list": JSON.stringify(options.prs ?? [PR]),
    "pr view": JSON.stringify({
      title: "Add a thing",
      body: "Why this change exists.",
      author: { login: "dan" },
      state: "OPEN",
      isDraft: false,
      baseRefName: "main",
      headRefName: "feature",
      headRefOid: "sha7",
      comments: [{ author: { login: "kim" }, body: "Looks good.", createdAt: "2026-01-01" }],
      files: [{ path: "src/a.ts", additions: 3, deletions: 1 }],
    }),
    "api --paginate repos": JSON.stringify([
      { path: "src/a.ts", line: 11, user: { login: "sam" }, body: "off by one" },
    ]),
    // A hunk covering lines 1-20 of the new file, so the fixtures' anchors
    // (src/a.ts:10-12) are inside the diff the way a real finding's would be.
    "pr diff":
      "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,20 +1,20 @@\n-a\n+b",
    "api -X": JSON.stringify({ html_url: "https://github.com/acme/app/pull/7#c1" }),
    // The pending-review lookup and the add-comment mutation are both
    // `gh api graphql`; key them by the operation so they can differ.
    "api graphql -f query=query": "",
    // GitHub's stacks for the PR list. None by default, so lists group by branch.
    "api graphql -f query=query OpenPullRequestStacks": JSON.stringify([{
      data: { repository: { pullRequests: { nodes: [] } } },
    }]),
    "api graphql -f query=mutation": JSON.stringify({
      data: {
        addPullRequestReviewThread: {
          thread: { comments: { nodes: [{ url: "https://github.com/acme/app/pull/7#d1" }] } },
        },
      },
    }),
    "api repos/acme/app/git/trees": "vendor/outside.ts\nsrc/a.ts\nsrc/other.ts\nsrc/ref.ts",
    "api repos/acme/app/contents": JSON.stringify({
      encoding: "base64",
      content: Buffer.from(
        Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join("\n"),
        "utf8",
      ).toString("base64"),
    }),
    ...(options.projectSource === undefined
      ? {}
      : {
          [`-C ${options.projectSource} remote get-url origin`]: "git@github.com:acme/app.git\n",
          [`-C ${options.projectSource} fetch`]: "",
          [`-C ${options.projectSource} cat-file`]: "",
        }),
    ...options.ghOverrides,
  };

  /** The tab list of each thread, as BB would hold it. */
  const tabs = new Map<string, { revision: number; tabs: Record<string, unknown>[] }>();
  /** Counts down: how many more `tabs.update` calls reject on revision. */
  let tabUpdateConflicts = options.tabUpdateConflicts ?? 0;

  const { bb, harness } = createFakePluginHost({
    pluginId: "code-review",
    settings: { defaultProject: "proj_test", reviewSkills: "code-review", repos: REPO },
    sdk: {
      projects: {
        list: async () =>
          options.projectSource !== undefined
            ? [
                {
                  id: "proj_test",
                  name: "test",
                  sources: [
                    { type: "local_path", path: options.projectSource, hostId: "host_main" },
                  ],
                },
              ]
            : options.archivedThreadIds === undefined
              ? []
              : [{ id: "proj_test", name: "test" }],
        defaultExecutionOptions: async () => options.projectDefaultModel ?? null,
      },
      threads: {
        list: async (args) => {
          if (options.archivedListError !== undefined) {
            throw new Error(options.archivedListError);
          }
          return (options.archivedThreadIds ?? [])
            .filter(
              (id) =>
                args?.includeHidden === true || options.hiddenThreadIds?.includes(id) !== true,
            )
            .map((id) => makeThreadResponse({ id, archivedAt: 1 }));
        },
        spawn: async (args) => {
          if (options.spawnError !== undefined) throw new Error(options.spawnError);
          spawned.push({
            prompt: args.prompt ?? "",
            projectId: args.projectId,
            title: args.title ?? "",
            parentThreadId: args.parentThreadId ?? null,
            visibility: args.visibility ?? null,
            providerId: args.providerId ?? null,
            model: args.model ?? null,
            reasoningLevel: args.reasoningLevel ?? null,
            serviceTier: args.serviceTier ?? null,
            environment: args.environment ?? null,
          });
          const id = `thr_${spawned.length}`;
          tabs.set(id, { revision: 1, tabs: [] });
          return makeThreadResponse({ id });
        },
        get: async ({ threadId }: { threadId: string }) => {
          if (options.missingThreadIds?.includes(threadId) === true) {
            throw new Error(`no such thread: ${threadId}`);
          }
          return makeThreadResponse({
            id: threadId,
            environmentId: null,
            // An archived thread is a normal successful get, with archivedAt set.
            archivedAt: options.archivedThreadIds?.includes(threadId) === true ? 1 : null,
            status: threadStatus.get(threadId) ?? "idle",
          });
        },
        tabs: {
          get: async ({ threadId }: { threadId: string }) =>
            tabs.get(threadId) ?? { revision: 1, tabs: [] },
          update: async (args: {
            threadId: string;
            expectedRevision: number;
            tabs: Record<string, unknown>[];
          }) => {
            const current = tabs.get(args.threadId) ?? { revision: 1, tabs: [] };
            if (tabUpdateConflicts > 0) {
              tabUpdateConflicts -= 1;
              // Someone else wrote in between: bump the revision and reject.
              tabs.set(args.threadId, { ...current, revision: current.revision + 1 });
              throw new Error("revision mismatch");
            }
            if (args.expectedRevision !== current.revision) throw new Error("revision mismatch");
            tabs.set(args.threadId, { revision: current.revision + 1, tabs: args.tabs });
            return { revision: current.revision + 1, tabs: args.tabs };
          },
        },
        archive: async ({ threadId }: { threadId: string }) => {
          if (options.archiveError !== undefined) throw new Error(options.archiveError);
          archived.push(threadId);
          return { archivedThreadIds: [threadId] };
        },
        queuedMessages: {
          list: async ({ threadId }: { threadId: string }) => queued.get(threadId) ?? [],
        },
        send: async (args) => {
          sent.push({
            threadId: args.threadId,
            mode: args.mode,
            text: (args.input ?? [])
              .map((part) => ("text" in part ? part.text : ""))
              .join(""),
          });
          return { ok: true as const, delivery: "sent" as const };
        },
      },
      files: {
        read: async ({ path }: { path: string }) => {
          const content = files[path];
          if (content === undefined) throw new Error(`ENOENT: ${path}`);
          return { content, contentEncoding: "utf8", sha256: "x", sizeBytes: content.length };
        },
      },
    },
  });

  await plugin(bb, {
    idleSettleMs: 0,
    async runCommand(file, args, _timeoutMs, stdin) {
      calls.push({ file, args, stdin });
      if (options.ghMissing === true) throw new Error("spawn gh ENOENT");
      const joined = args.join(" ");
      const failure = Object.keys(failures).find((prefix) => joined.startsWith(prefix));
      if (failure !== undefined) {
        throw new Error(`gh ${joined} failed: ${failures[failure]}`);
      }
      const key = Object.keys(gh)
        .sort((a, b) => b.length - a.length)
        .find((prefix) => joined.startsWith(prefix));
      if (key === undefined) throw new Error(`unstubbed command: ${file} ${joined}`);
      const answer = gh[key] ?? "";
      return { stdout: typeof answer === "function" ? answer() : answer, stderr: "" };
    },
  });

  const call = <T>(method: string, input?: unknown) =>
    harness.behavior.callRpc(method, input) as Promise<T>;

  const submit = (file = "/w/f.json") =>
    harness.behavior.runCli(["submit", "--review", REVIEW_ID, "--file", file], { cwd: "/w" });

  const findings = async () =>
    (await call<{ findings: FindingDto[] }>("getPullRequest", { repo: REPO, number: 7 })).findings;

  const review = async () =>
    (await call<{ review: ReviewDto }>("getPullRequest", { repo: REPO, number: 7 })).review;

  /** Change what a gh call answers, the way GitHub changes underneath. */
  const setGh = (prefix: string, stdout: string | (() => string)) => {
    gh[prefix] = stdout;
  };

  /** Change what `gh pr list` answers, the way GitHub changes underneath. */
  const setPullRequests = (next: unknown[]) => {
    gh["pr list"] = JSON.stringify(next);
  };

  /** A list fetch, which is also when finished reviews are swept. */
  const listPullRequests = (repo = REPO) =>
    call("listPullRequests", { repo, filter: { kind: "all" }, refresh: true });

  const tabsOf = (threadId: string) => tabs.get(threadId)?.tabs ?? [];

  /** Put tabs the user opened themselves in front of the plugin's own. */
  const seedTabs = (threadId: string, extra: Record<string, unknown>[]) => {
    const current = tabs.get(threadId) ?? { revision: 1, tabs: [] };
    tabs.set(threadId, { revision: current.revision, tabs: [...extra, ...current.tabs] });
  };

  /** Answer a question the way the review thread does. */
  const answer = (questionId: string, body: unknown) => {
    const file = `/w/answer-${questionId}.json`;
    files[file] = JSON.stringify(body);
    return harness.behavior.runCli(["answer", "--question", questionId, "--file", file], {
      cwd: "/w",
    });
  };

  /** Edit the submitted report the way the review thread does. */
  const edit = (body: unknown, file = "/w/edit.json") => {
    files[file] = JSON.stringify(body);
    return harness.behavior.runCli(["edit", "--review", REVIEW_ID, "--file", file], { cwd: "/w" });
  };

  /** End a turn of the review thread. */
  const idle = (threadId: string, lastAssistantText: string | null = null) =>
    harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: threadId }),
      lastAssistantText,
    });

  return {
    bb,
    harness,
    answer,
    edit,
    idle,
    queued,
    threadStatus,
    tabsOf,
    seedTabs,
    calls,
    spawned,
    sent,
    archived,
    failures,
    call,
    setGh,
    submit,
    findings,
    review,
    setPullRequests,
    listPullRequests,
  };
}

type Host = Awaited<ReturnType<typeof makeHost>>;

const report = (entries: unknown[] = [FINDING], overview = "looks ok") =>
  JSON.stringify({ overview, findings: entries });

/** Start a review and hand its findings file in, the way a review thread does. */
async function runReview(host: Host): Promise<FindingDto[]> {
  await host.call("startReview", { repo: REPO, number: 7 });
  const result = await host.submit();
  expect(result.exitCode, result.stderr).toBe(0);
  return host.findings();
}

describe("status", () => {
  it("reports gh ready, the viewer, the repos, and the teams", async () => {
    const { call } = await makeHost();
    const status = await call<{
      state: string;
      viewer: string | null;
      repos: string[];
      myTeams: string[];
      skills: string[];
    }>("status", null);
    expect(status.state).toBe("ready");
    expect(status.viewer).toBe("robennals");
    expect(status.repos).toEqual([REPO]);
    expect(status.myTeams).toEqual(["acme/core", "acme/infra"]);
    expect(status.skills).toEqual(["code-review"]);
  });

  it("degrades to needs-configuration when gh is not installed", async () => {
    const { call, harness } = await makeHost({ ghMissing: true });
    const status = await call<{ state: string; repos: string[] }>("status", null);
    expect(status.state).toBe("needs_configuration");
    // The repo list still comes from settings, so the panel explains itself.
    expect(status.repos).toEqual([REPO]);
    expect(harness.needsConfigurationMessages.join(" ")).toContain("GitHub CLI not found");
  });

  it("stays retryable when gh has credentials but the API is unreachable", async () => {
    // A network blip is not a configuration problem: latching here would make
    // the panel need a manual reload once the network came back.
    const { call, harness } = await makeHost({
      ghFailures: { "auth status": "network is unreachable" },
    });
    const status = await call<{ state: string; detail: string | null }>("status", null);
    expect(status.state).toBe("unavailable");
    expect(status.detail).toContain("network is unreachable");
    expect(harness.needsConfigurationMessages).toEqual([]);
  });

  it("needs configuration when gh is installed but holds no credentials", async () => {
    const { call, harness } = await makeHost({
      ghFailures: { "auth status": "not logged in", "auth token": "no oauth token found" },
    });
    const status = await call<{ state: string }>("status", null);
    expect(status.state).toBe("needs_configuration");
    expect(harness.needsConfigurationMessages.join(" ")).toContain("not authenticated");
  });

  it("leaves the team filters empty rather than failing without the read:org scope", async () => {
    const { call } = await makeHost({
      ghOverrides: { "api --paginate": "" },
    });
    const status = await call<{ state: string; myTeams: string[] }>("status", null);
    expect(status.state).toBe("ready");
    expect(status.myTeams).toEqual([]);
  });
});

describe("listPullRequests", () => {
  const teamPr = { ...PR, number: 8, reviewRequests: [{ __typename: "Team", slug: "acme/core" }] };
  const nobodyPr = { ...PR, number: 9, reviewRequests: [] };

  describe("stacks", () => {
    type StackedList = {
      pullRequests: Array<{ number: number; stack: unknown }>;
      stacks: number[][];
      stackmates: Array<{ number: number }>;
    };
    const STACKS_QUERY = "api graphql -f query=query OpenPullRequestStacks";
    const list = (call: <T>(method: string, input?: unknown) => Promise<T>, filter: unknown) =>
      call<StackedList>("listPullRequests", { repo: REPO, filter });

    it("groups pull requests based on each other's branches, top first", async () => {
      const bottom = { ...PR, number: 1, headRefName: "one", baseRefName: "main" };
      const middle = { ...PR, number: 2, headRefName: "two", baseRefName: "one" };
      const top = { ...PR, number: 3, headRefName: "three", baseRefName: "two" };
      const { call } = await makeHost({ prs: [bottom, top, middle, PR] });
      const result = await list(call, { kind: "all" });
      expect(result.stacks).toEqual([[3, 2, 1]]);
      expect(result.stackmates).toEqual([]);
    });

    it("returns the members a filter leaves out, so the stack can still be drawn whole", async () => {
      // Only the middle one asks for my review; the others are someone else's.
      const bottom = { ...PR, number: 1, headRefName: "one", baseRefName: "main", reviewRequests: [] };
      const middle = { ...PR, number: 2, headRefName: "two", baseRefName: "one" };
      const top = { ...PR, number: 3, headRefName: "three", baseRefName: "two", reviewRequests: [] };
      const { call } = await makeHost({ prs: [bottom, middle, top] });
      const result = await list(call, { kind: "mine" });
      expect(result.pullRequests.map((pr) => pr.number)).toEqual([2]);
      expect(result.stacks).toEqual([[3, 2, 1]]);
      expect(result.stackmates.map((pr) => pr.number).sort()).toEqual([1, 3]);
    });

    it("leaves out stacks with nothing the filter picks", async () => {
      const bottom = { ...PR, number: 1, headRefName: "one", reviewRequests: [] };
      const top = { ...PR, number: 2, headRefName: "two", baseRefName: "one", reviewRequests: [] };
      const { call } = await makeHost({ prs: [PR, bottom, top] });
      const result = await list(call, { kind: "mine" });
      expect(result.stacks).toEqual([]);
      expect(result.stackmates).toEqual([]);
    });

    it("takes a GitHub stack as GitHub orders it", async () => {
      // Unrelated branch names, so only GitHub's stack can tie these together.
      const lower = { ...PR, number: 4, headRefName: "x" };
      const upper = { ...PR, number: 5, headRefName: "y" };
      const { call } = await makeHost({
        prs: [upper, lower],
        ghOverrides: {
          // Two pages, as `gh api --paginate --slurp` returns a long list.
          [STACKS_QUERY]: JSON.stringify([
            { data: { repository: { pullRequests: { nodes: [
              { number: 5, stack: { number: 1 }, stackEntry: { position: 2 } },
            ] } } } },
            { data: { repository: { pullRequests: { nodes: [
              { number: 4, stack: { number: 1 }, stackEntry: { position: 1 } },
            ] } } } },
          ]),
        },
      });
      const result = await list(call, { kind: "all" });
      expect(result.stacks).toEqual([[5, 4]]);
      expect(result.pullRequests.find((pr) => pr.number === 4)?.stack).toEqual({ number: 1, position: 1 });
    });

    it("still lists pull requests when GitHub's stacks cannot be read", async () => {
      const bottom = { ...PR, number: 1, headRefName: "one" };
      const top = { ...PR, number: 2, headRefName: "two", baseRefName: "one" };
      const { call } = await makeHost({
        prs: [bottom, top],
        ghFailures: { [STACKS_QUERY]: "Field 'stack' doesn't exist on type 'PullRequest'" },
      });
      const result = await list(call, { kind: "all" });
      expect(result.pullRequests.map((pr) => pr.number).sort()).toEqual([1, 2]);
      expect(result.stacks).toEqual([[2, 1]]);
    });
  });

  it("filters by who was asked to review", async () => {
    const { call } = await makeHost({ prs: [PR, teamPr, nobodyPr] });
    const numbers = async (filter: unknown) =>
      (
        await call<{ pullRequests: Array<{ number: number }> }>("listPullRequests", {
          repo: REPO,
          filter,
        })
      ).pullRequests
        .map((pr) => pr.number)
        .sort();

    expect(await numbers({ kind: "mine" })).toEqual([7]);
    expect(await numbers({ kind: "my-teams" })).toEqual([8]);
    expect(await numbers({ kind: "team", teamSlug: "acme/core" })).toEqual([8]);
    expect(await numbers({ kind: "all" })).toEqual([7, 8, 9]);
  });

  it("leaves out pull requests you opened yourself", async () => {
    const mine = { ...PR, number: 10, author: { login: "robennals" } };
    const { call } = await makeHost({ prs: [PR, mine] });
    const { pullRequests } = await call<{ pullRequests: Array<{ number: number }> }>(
      "listPullRequests",
      { repo: REPO, filter: { kind: "all" } },
    );
    expect(pullRequests.map((pr) => pr.number)).toEqual([7]);
  });

  it("shows your own pull requests under the authored filter", async () => {
    const mine = { ...PR, number: 10, author: { login: "robennals" } };
    const { call } = await makeHost({ prs: [PR, mine] });
    const { pullRequests } = await call<{ pullRequests: Array<{ number: number }> }>(
      "listPullRequests",
      { repo: REPO, filter: { kind: "authored" } },
    );
    expect(pullRequests.map((pr) => pr.number)).toEqual([10]);
  });

  it("carries this plugin's review state onto each row", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() } });
    await runReview(host);
    const { pullRequests } = await host.call<{
      pullRequests: Array<{ reviewStatus: string; openFindings: number; postedFindings: number }>;
    }>("listPullRequests", { repo: REPO, filter: { kind: "all" }, refresh: true });
    expect(pullRequests[0]?.reviewStatus).toBe("reported");
    expect(pullRequests[0]?.openFindings).toBe(1);
    expect(pullRequests[0]?.postedFindings).toBe(0);
  });

  it("rejects a repo that is not owner/repo", async () => {
    const { call } = await makeHost();
    await expect(
      call("listPullRequests", { repo: "not-a-repo", filter: { kind: "all" } }),
    ).rejects.toThrow(/expected owner\/repo/);
  });

  it("only calls gh when the user asks, however long it has been", async () => {
    // The list is what you last pulled until you press Refresh: re-opening the
    // panel must never silently re-run gh.
    const { call, calls } = await makeHost();
    const listCalls = () =>
      calls.filter((entry) => entry.args[0] === "pr" && entry.args[1] === "list").length;

    await call("listPullRequests", { repo: REPO, filter: { kind: "all" } });
    const afterFirst = listCalls();
    expect(afterFirst).toBe(1);

    for (let i = 0; i < 5; i += 1) {
      await call("listPullRequests", { repo: REPO, filter: { kind: "all" } });
    }
    expect(listCalls()).toBe(afterFirst);

    await call("listPullRequests", { repo: REPO, filter: { kind: "all" }, refresh: true });
    expect(listCalls()).toBe(afterFirst + 1);
  });

  it("reports when the list was last pulled", async () => {
    const { call } = await makeHost();
    const first = await call<{ fetchedAt: string }>("listPullRequests", {
      repo: REPO,
      filter: { kind: "all" },
    });
    expect(Number.isNaN(Date.parse(first.fetchedAt))) .toBe(false);

    const cached = await call<{ fetchedAt: string }>("listPullRequests", {
      repo: REPO,
      filter: { kind: "all" },
    });
    // A cached read reports the original fetch time, not "now".
    expect(cached.fetchedAt).toBe(first.fetchedAt);
  });

  it("stores the list in the plugin database, not just in memory", async () => {
    // Durability is the point: the panel must survive a reload or a restart.
    // The fake host closes every database handle on reload, so this asserts
    // the row is on disk; the reload itself is verified against a live server.
    const host = await makeHost();
    await host.call("listPullRequests", { repo: REPO, filter: { kind: "all" } });
    const row = host.bb.storage
      .database()
      .prepare(`SELECT prs, fetched_at FROM pr_cache WHERE repo = ?`)
      .get(REPO) as { prs: string; fetched_at: string } | undefined;
    expect(row).toBeDefined();
    expect(JSON.parse(row?.prs ?? "[]")).toHaveLength(1);
    expect(Number.isNaN(Date.parse(row?.fetched_at ?? ""))).toBe(false);
  });

  it("still reflects review state changes without re-fetching the list", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() } });
    await host.call("listPullRequests", { repo: REPO, filter: { kind: "all" } });
    const before = host.calls.filter((entry) => entry.args[1] === "list").length;
    await runReview(host);
    const after = await host.call<{
      pullRequests: Array<{ reviewStatus: string; openFindings: number }>;
    }>("listPullRequests", { repo: REPO, filter: { kind: "all" } });
    expect(after.pullRequests[0]?.reviewStatus).toBe("reported");
    expect(after.pullRequests[0]?.openFindings).toBe(1);
    expect(host.calls.filter((entry) => entry.args[1] === "list").length).toBe(before);
  });
});

describe("getPullRequest", () => {
  it("is a cheap read: no diff fetch, because the panel shows issues", async () => {
    // The diff lives on GitHub and the reviewed snapshot is already stored, so
    // viewing a PR must not cost a `gh pr diff` every time.
    const host = await makeHost();
    const before = host.calls.filter((entry) => entry.args.join(" ").startsWith("pr diff")).length;
    const detail = await host.call<{
      pullRequest: { title: string } | null;
      review: ReviewDto | null;
    }>("getPullRequest", { repo: REPO, number: 7 });
    expect(detail.pullRequest?.title).toBe("Add a thing");
    expect(detail.review).toBeNull();
    const after = host.calls.filter((entry) => entry.args.join(" ").startsWith("pr diff")).length;
    expect(after).toBe(before);
  });

  it("returns the PR's findings once a review has reported", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() } });
    await runReview(host);
    const detail = await host.call<{ review: ReviewDto; findings: FindingDto[] }>(
      "getPullRequest",
      { repo: REPO, number: 7 },
    );
    expect(detail.review.status).toBe("reported");
    expect(detail.findings).toHaveLength(1);
  });

  it("reads a merged PR from GitHub, since the open list leaves it out", async () => {
    const host = await makeHost({
      prs: [],
      ghOverrides: { "pr view": JSON.stringify({ ...PR, state: "MERGED" }) },
    });
    const views = () =>
      host.calls.filter((entry) => entry.args.join(" ").startsWith("pr view 7")).length;
    const read = () =>
      host.call<{ pullRequest: { url: string; state: string } | null }>("getPullRequest", {
        repo: REPO,
        number: 7,
      });
    const detail = await read();
    expect(detail.pullRequest?.state).toBe("merged");
    expect(detail.pullRequest?.url).toBe("https://github.com/acme/app/pull/7");
    // A merged PR never changes again, so it is not refetched on every view.
    const before = views();
    await read();
    expect(views()).toBe(before);
  });

  it("still shows the review when GitHub cannot find the PR", async () => {
    const host = await makeHost({ prs: [], ghFailures: { "pr view": "no pull request found" } });
    const detail = await host.call<{ pullRequest: unknown }>("getPullRequest", {
      repo: REPO,
      number: 7,
    });
    expect(detail.pullRequest).toBeNull();
  });
});

describe("startReview", () => {
  it("spawns a thread carrying the review id, findings path, and skills", async () => {
    const { call, spawned } = await makeHost();
    const { review } = await call<{ review: ReviewDto }>("startReview", { repo: REPO, number: 7 });
    expect(review.id).toBe(REVIEW_ID);
    expect(review.status).toBe("running");
    expect(review.threadId).toBe("thr_1");
    expect(review.skills).toEqual(["code-review"]);

    // The repo is the thread's project already, so the title spends its first
    // characters on what tells one review thread apart from the next.
    expect(spawned[0]?.title).toBe("Review #7 - Add a thing");

    const prompt = spawned[0]?.prompt ?? "";
    expect(prompt).toContain(`bb code-review submit --review ${REVIEW_ID}`);
    expect(prompt).toContain(review.findingsPath as string);
    expect(prompt).toContain("Do NOT post anything to GitHub");
    expect(spawned[0]?.projectId).toBe("proj_test");
  });

  it("runs the review in a worktree at the PR's head commit", async () => {
    const { call, calls, spawned } = await makeHost({ projectSource: "/src/app" });
    await call("startReview", { repo: REPO, number: 7 });
    // refs/pull/<n>/head also covers PRs from forks, whose branch is not on origin.
    expect(calls.map((entry) => entry.args.join(" "))).toContain(
      "-C /src/app fetch --no-tags origin +refs/pull/7/head:refs/bb-code-review/pull/7",
    );
    expect(spawned[0]?.environment).toEqual({
      type: "host",
      hostId: "host_main",
      workspace: { type: "managed-worktree", baseBranch: { kind: "named", name: "sha7" } },
    });
    expect(spawned[0]?.prompt).toContain("Your checkout is at that same head commit");
  });

  it("falls back to the project default, and says so, when the head cannot be fetched", async () => {
    const { call, spawned } = await makeHost({
      projectSource: "/src/app",
      ghFailures: { "-C /src/app fetch": "Could not resolve host: github.com" },
    });
    const { review } = await call<{ review: ReviewDto }>("startReview", { repo: REPO, number: 7 });
    expect(review.status).toBe("running");
    expect(spawned[0]?.environment).toEqual({ type: "project-default" });
    expect(spawned[0]?.prompt).toContain("Your checkout could NOT be put on that commit");
  });

  it("honours a per-run skill override", async () => {
    const { call, spawned } = await makeHost();
    const { review } = await call<{ review: ReviewDto }>("startReview", {
      repo: REPO,
      number: 7,
      skills: ["rob-review", "security-review"],
    });
    expect(review.skills).toEqual(["rob-review", "security-review"]);
    expect(spawned[0]?.prompt).toContain("`security-review` skill");
  });

  it("leaves the model to the project's default until one is chosen", async () => {
    const { call, spawned } = await makeHost();
    await call("startReview", { repo: REPO, number: 7 });
    expect(spawned[0]).toMatchObject({
      providerId: null,
      model: null,
      reasoningLevel: null,
      serviceTier: null,
    });
  });

  it("runs the review on the chosen model", async () => {
    const { call, spawned } = await makeHost();
    const chosen = { providerId: "codex", model: "gpt-6-astra", reasoningLevel: "high" };
    await call("setReviewModel", chosen);
    await call("startReview", { repo: REPO, number: 7 });
    expect(spawned[0]).toMatchObject({ ...chosen, serviceTier: null });
  });

  it("explains how to fix it when no BB project is attached to the repo", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "code-review",
      // No defaultProject, and no project whose checkout points at the repo.
      settings: { repos: REPO },
      sdk: { projects: { list: async () => [] } },
    });
    await plugin(bb, {
      async runCommand(_file, args) {
        const joined = args.join(" ");
        if (joined.startsWith("pr list")) return { stdout: JSON.stringify([PR]), stderr: "" };
        if (joined.startsWith("pr view")) {
          return { stdout: JSON.stringify({ title: "Add a thing", headRefOid: "sha7" }), stderr: "" };
        }
        if (joined.startsWith("pr diff")) return { stdout: "", stderr: "" };
        if (joined.startsWith("api user")) {
          return { stdout: JSON.stringify({ login: "robennals" }), stderr: "" };
        }
        return { stdout: "[]", stderr: "" };
      },
    });
    await expect(
      harness.behavior.callRpc("startReview", { repo: REPO, number: 7 }),
    ).rejects.toThrow(/No BB project is attached to acme\/app/);
  });

  it("marks the review failed instead of leaving it stuck when the spawn fails", async () => {
    const host = await makeHost({ spawnError: "no provider available" });
    await expect(host.call("startReview", { repo: REPO, number: 7 })).rejects.toThrow(
      /no provider available/,
    );
    const review = await host.review();
    expect(review.status).toBe("failed");
    expect(review.error).toContain("no provider available");
  });
});

describe("submitting findings", () => {
  it("imports the file the agent wrote and marks the review reported", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() } });
    const findings = await runReview(host);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.title).toBe("Off by one");
    expect(findings[0]?.startLine).toBe(10);
    expect(findings[0]?.endLine).toBe(12);
    expect(findings[0]?.state).toBe("open");
    expect(findings[0]?.draftComment).toBeNull();

    const review = await host.review();
    expect(review.status).toBe("reported");
    expect(review.overview).toBe("looks ok");
  });

  it("resolves a relative --file against the invoking cwd", async () => {
    const host = await makeHost({ files: { "/w/out/f.json": report() } });
    await host.call("startReview", { repo: REPO, number: 7 });
    const result = await host.submit("out/f.json");
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toContain("Submitted 1 finding");
  });

  it("sorts findings by severity, worst first", async () => {
    const host = await makeHost({
      files: {
        "/w/f.json": report([
          { ...FINDING, severity: "nit", title: "N" },
          { ...FINDING, severity: "blocker", title: "B" },
          { ...FINDING, severity: "medium", title: "M" },
        ]),
      },
    });
    expect((await runReview(host)).map((finding) => finding.title)).toEqual(["B", "M", "N"]);
  });

  it("imports the good findings and warns about a bad one", async () => {
    const host = await makeHost({
      files: { "/w/f.json": report([FINDING, { file: "only-a-path.ts" }]) },
    });
    await host.call("startReview", { repo: REPO, number: 7 });
    const result = await host.submit();
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Submitted 1 finding");
    expect(result.stdout).toContain("Warning: finding 2 dropped");
  });

  it("rejects a file that is not a findings report, and prints the schema back", async () => {
    const host = await makeHost({ files: { "/w/f.json": "not json at all" } });
    await host.call("startReview", { repo: REPO, number: 7 });
    const result = await host.submit();
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("not a valid findings file");
    expect(result.stderr).toContain('"suggestedComment"');
  });

  it("accepts an empty findings array as a clean review", async () => {
    const host = await makeHost({ files: { "/w/f.json": report([], "nothing to flag") } });
    expect(await runReview(host)).toEqual([]);
    expect((await host.review()).status).toBe("reported");
  });
});

describe("paths in a submitted report", () => {
  it("rejects a bare filename and names the file it probably meant", async () => {
    const host = await makeHost({
      files: {
        "/w/f.json": report([{ ...FINDING, file: "a.ts" }]),
      },
    });
    await host.call("startReview", { repo: REPO, number: 7 });
    const result = await host.submit();
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("does not name a real file");
    expect(result.stderr).toContain("finding 1, file: a.ts");
    expect(result.stderr).toContain("did you mean src/a.ts?");
    // Nothing is imported, so the agent fixes and resubmits.
    expect(await host.findings()).toEqual([]);
  });

  it("rejects a bad path inside references, naming the entry", async () => {
    const host = await makeHost({
      files: {
        "/w/f.json": report([
          {
            ...FINDING,
            references: [{ file: "nope.ts", startLine: 1, endLine: 1, note: "n" }],
          },
        ]),
      },
    });
    await host.call("startReview", { repo: REPO, number: 7 });
    const result = await host.submit();
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("references[0].file: nope.ts");
    expect(result.stderr).toContain("no file with that name exists");
  });

  it("lists every candidate when a name is genuinely ambiguous", async () => {
    const host = await makeHost({
      ghOverrides: { "api repos/acme/app/git/trees": "a/dup.ts\nb/dup.ts\nsrc/a.ts" },
      files: { "/w/f.json": report([{ ...FINDING, file: "dup.ts" }]) },
    });
    await host.call("startReview", { repo: REPO, number: 7 });
    const result = await host.submit();
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("could be: a/dup.ts, b/dup.ts");
  });

  it("accepts full repo-relative paths", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() } });
    await host.call("startReview", { repo: REPO, number: 7 });
    const result = await host.submit();
    expect(result.exitCode, result.stderr).toBe(0);
    expect(await host.findings()).toHaveLength(1);
  });

  it("does not block a submit when the repo tree cannot be read", async () => {
    // Validation is a guard rail, not a gate: losing a whole review because a
    // tree lookup failed would be worse than an unresolved path.
    const host = await makeHost({
      ghFailures: { "api repos/acme/app/git/trees": "500" },
      files: { "/w/f.json": report([{ ...FINDING, file: "a.ts" }]) },
    });
    await host.call("startReview", { repo: REPO, number: 7 });
    const result = await host.submit();
    expect(result.exitCode, result.stderr).toBe(0);
  });

  it("still accepts an empty report without a tree lookup", async () => {
    const host = await makeHost({ files: { "/w/f.json": report([]) } });
    await host.call("startReview", { repo: REPO, number: 7 });
    expect((await host.submit()).exitCode).toBe(0);
    expect(host.calls.filter((entry) => entry.args.join(" ").includes("/git/trees/"))).toEqual([]);
  });
});

describe("the overview", () => {
  const reviewOf = async (host: Host) =>
    (
      await host.call<{ review: ReviewDto | null }>("getPullRequest", {
        repo: REPO,
        number: 7,
      })
    ).review;

  const withOverview = (overview: string, overviewDetails: string) =>
    JSON.stringify({ overview, overviewDetails, findings: [FINDING] });

  it("serves both parts with the review, as the agent wrote them", async () => {
    const details = "- **Retries move into the client.**\n\n  ```ts\n  await retry(call);\n  ```";
    const host = await makeHost({
      files: { "/w/f.json": withOverview("- **Retries move.**", details) },
    });
    await runReview(host);
    const review = await reviewOf(host);
    expect(review?.overview).toBe("- **Retries move.**");
    expect(review?.overviewDetails).toBe(details);
  });

  it("clears both as soon as a re-run starts, so stale ones are not shown", async () => {
    const host = await makeHost({ files: { "/w/f.json": withOverview("brief", "full") } });
    await runReview(host);
    await host.call("startReview", { repo: REPO, number: 7 });
    const review = await reviewOf(host);
    expect(review?.overview).toBe("");
    expect(review?.overviewDetails).toBe("");
  });

  it("warns, without failing, when the report has none", async () => {
    const host = await makeHost({ files: { "/w/f.json": report([FINDING], "") } });
    await host.call("startReview", { repo: REPO, number: 7 });
    const result = await host.submit();
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Warning: no "overview"');
  });
});

describe("the purpose", () => {
  const reviewOf = async (host: Host) =>
    (
      await host.call<{ review: ReviewDto | null }>("getPullRequest", {
        repo: REPO,
        number: 7,
      })
    ).review;

  const withPurpose = (purpose: string, purposeDetails: string) =>
    JSON.stringify({ purpose, purposeDetails, overview: "o", findings: [FINDING] });

  it("serves both parts with the review, as the agent wrote them", async () => {
    const host = await makeHost({
      files: { "/w/f.json": withPurpose("- **Sessions never expired.**", "- **In full.**") },
    });
    await runReview(host);
    const review = await reviewOf(host);
    expect(review?.purpose).toBe("- **Sessions never expired.**");
    expect(review?.purposeDetails).toBe("- **In full.**");
  });

  it("clears both as soon as a re-run starts, so stale ones are not shown", async () => {
    const host = await makeHost({ files: { "/w/f.json": withPurpose("brief", "full") } });
    await runReview(host);
    await host.call("startReview", { repo: REPO, number: 7 });
    const review = await reviewOf(host);
    expect(review?.purpose).toBe("");
    expect(review?.purposeDetails).toBe("");
  });

  it("warns, without failing, when the report has none", async () => {
    const host = await makeHost({ files: { "/w/f.json": report([FINDING]) } });
    await host.call("startReview", { repo: REPO, number: 7 });
    const result = await host.submit();
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Warning: no "purpose"');
  });
});

describe("re-running a review", () => {
  // The repo's file list used to be cached per review, so a re-run on a newer
  // head checked paths against the first run's commit and rejected every file
  // the PR had added since.
  it("checks paths against the commit the re-run reviews, not the first run's", async () => {
    const added = { ...FINDING, file: "src/new.ts", title: "In a new file" };
    const host = await makeHost({ files: { "/w/f.json": report(), "/w/g.json": report([added]) } });
    await runReview(host);

    host.setGh(
      "pr view",
      JSON.stringify({
        title: "Add a thing",
        body: "",
        author: { login: "dan" },
        state: "OPEN",
        isDraft: false,
        baseRefName: "main",
        headRefName: "feature",
        headRefOid: "sha8",
        comments: [],
        files: [{ path: "src/new.ts", additions: 1, deletions: 0 }],
      }),
    );
    host.setGh("api repos/acme/app/git/trees", "src/a.ts\nsrc/new.ts");
    await host.call("startReview", { repo: REPO, number: 7 });
    const result = await host.submit("/w/g.json");
    expect(result.exitCode, result.stderr).toBe(0);
    expect((await host.findings()).map((entry) => entry.file)).toContain("src/new.ts");
  });

  it("replaces untouched findings and keeps the ones already posted", async () => {
    const host = await makeHost({
      files: { "/w/f.json": report([FINDING, { ...FINDING, title: "Second", startLine: 20 }]) },
    });
    const first = await runReview(host);
    expect(first).toHaveLength(2);
    await host.call("postFinding", { findingId: first[0]?.id, mode: "inline" });

    await host.call("startReview", { repo: REPO, number: 7 });
    expect((await host.submit()).exitCode).toBe(0);

    const findings = await host.findings();
    const posted = findings.filter((finding) => finding.state === "posted");
    const open = findings.filter((finding) => finding.state === "open");
    expect(posted).toHaveLength(1);
    expect(posted[0]?.id).toBe(first[0]?.id);
    // Both findings come back fresh; the posted one is not duplicated away.
    expect(open).toHaveLength(2);
  });

  it("keeps a dismissal across a re-run", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() } });
    const [finding] = await runReview(host);
    await host.call("setFindingState", { findingId: finding?.id, state: "dismissed" });

    await host.call("startReview", { repo: REPO, number: 7 });
    expect((await host.submit()).exitCode).toBe(0);
    const findings = await host.findings();
    expect(findings.filter((entry) => entry.state === "dismissed")).toHaveLength(1);
  });
});

describe("editing, posting, and dismissing", () => {
  it("stores an edit and clears it when it matches the suggestion again", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() } });
    const [finding] = await runReview(host);
    const edited = await host.call<{ finding: FindingDto }>("setFindingComment", {
      findingId: finding?.id,
      comment: "My own wording.",
    });
    expect(edited.finding.draftComment).toBe("My own wording.");

    const reverted = await host.call<{ finding: FindingDto }>("setFindingComment", {
      findingId: finding?.id,
      comment: FINDING.suggestedComment,
    });
    // Back to the suggestion, so the panel should stop calling it edited.
    expect(reverted.finding.draftComment).toBeNull();
  });

  it("posts the edited comment, not the original suggestion", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() } });
    const [finding] = await runReview(host);
    await host.call("setFindingComment", { findingId: finding?.id, comment: "Edited text." });
    const posted = await host.call<{ finding: FindingDto }>("postFinding", {
      findingId: finding?.id,
      mode: "inline",
    });
    expect(posted.finding.state).toBe("posted");
    expect(posted.finding.commentUrl).toBe("https://github.com/acme/app/pull/7#c1");

    const apiCall = host.calls.find((entry) => entry.args.includes("-X"));
    expect(apiCall?.args).toContain("body=Edited text.");
    expect(apiCall?.args).toContain("repos/acme/app/pulls/7/comments");
    // The head SHA is re-read at post time rather than reused from the listing.
    expect(apiCall?.args).toContain("commit_id=sha7");
  });

  it("posts a general PR comment when asked for one", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() } });
    const [finding] = await runReview(host);
    await host.call("postFinding", { findingId: finding?.id, mode: "issue" });
    const apiCall = host.calls.find((entry) => entry.args.includes("-X"));
    expect(apiCall?.args).toContain("repos/acme/app/issues/7/comments");
  });

  it("refuses to post the same finding twice", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() } });
    const [finding] = await runReview(host);
    await host.call("postFinding", { findingId: finding?.id, mode: "inline" });
    await expect(
      host.call("postFinding", { findingId: finding?.id, mode: "inline" }),
    ).rejects.toThrow(/already been posted/);
  });

  it("refuses to post an empty comment", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() } });
    const [finding] = await runReview(host);
    await host.call("setFindingComment", { findingId: finding?.id, comment: "   " });
    await expect(
      host.call("postFinding", { findingId: finding?.id, mode: "inline" }),
    ).rejects.toThrow(/comment is empty/);
  });

  it("dismisses and restores, but will not dismiss something already posted", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() } });
    const [finding] = await runReview(host);
    const dismissed = await host.call<{ finding: FindingDto }>("setFindingState", {
      findingId: finding?.id,
      state: "dismissed",
    });
    expect(dismissed.finding.state).toBe("dismissed");
    await host.call("setFindingState", { findingId: finding?.id, state: "open" });
    await host.call("postFinding", { findingId: finding?.id, mode: "inline" });
    await expect(
      host.call("setFindingState", { findingId: finding?.id, state: "dismissed" }),
    ).rejects.toThrow(/already been posted/);
  });

  it("reports an unknown finding id rather than failing silently", async () => {
    const { call } = await makeHost();
    await expect(call("setFindingComment", { findingId: "nope", comment: "x" })).rejects.toThrow(
      /No finding with id nope/,
    );
  });
});

describe("posting while a review is already open on GitHub", () => {
  const PENDING_ID = "PRR_abc";
  /** gh --jq reduces the pending-review query to the id, or empty. */
  const withPending = (overrides: Record<string, string> = {}) => ({
    "api graphql -f query=query": PENDING_ID,
    ...overrides,
  });

  it("adds the comment to the pending review instead of failing", async () => {
    // GitHub refuses a standalone review comment while the viewer has an
    // unsubmitted review: "one pending review per pull request".
    const host = await makeHost({
      files: { "/w/f.json": report() },
      ghOverrides: withPending(),
    });
    const [finding] = await runReview(host);
    const posted = await host.call<{ finding: FindingDto }>("postFinding", {
      findingId: finding?.id,
      mode: "inline",
    });
    expect(posted.finding.state).toBe("posted");
    expect(posted.finding.postedAs).toBe("pending-review");

    const mutation = host.calls.find((entry) => entry.args.join(" ").includes("addPullRequestReviewThread"));
    expect(mutation).toBeDefined();
    expect(mutation?.args).toContain(`reviewId=${PENDING_ID}`);
    expect(mutation?.args).toContain("path=src/a.ts");
    expect(mutation?.args).toContain("line=12");
    expect(mutation?.args).toContain("startLine=10");
    // The standalone create-comment endpoint must not be attempted at all.
    // (Reading that same path is how the snapshot fetches review comments, so
    // match the POST specifically.)
    const postedStandalone = host.calls.some(
      (entry) =>
        entry.args.includes("-X") &&
        entry.args.includes("POST") &&
        entry.args.includes("repos/acme/app/pulls/7/comments"),
    );
    expect(postedStandalone).toBe(false);
  });

  it("omits the range arguments for a single-line comment", async () => {
    const host = await makeHost({
      files: { "/w/f.json": report([{ ...FINDING, startLine: 10, endLine: 10 }]) },
      ghOverrides: withPending(),
    });
    const [finding] = await runReview(host);
    await host.call("postFinding", { findingId: finding?.id, mode: "inline" });
    const mutation = host.calls.find((entry) => entry.args.join(" ").includes("addPullRequestReviewThread"));
    expect(mutation?.args.some((arg) => arg.startsWith("startLine="))).toBe(false);
  });

  it("uses the ordinary endpoint when there is no pending review", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() } });
    const [finding] = await runReview(host);
    const posted = await host.call<{ finding: FindingDto }>("postFinding", {
      findingId: finding?.id,
      mode: "inline",
    });
    expect(posted.finding.postedAs).toBe("comment");
    expect(
      host.calls.some(
        (entry) =>
          entry.args.includes("-X") &&
          entry.args.includes("POST") &&
          entry.args.includes("repos/acme/app/pulls/7/comments"),
      ),
    ).toBe(true);
  });

it("starts a pending review when asked and there is none", async () => {
    // The reviewer wants one draft shared with the GitHub UI, so the plugin
    // has to be able to open it, not only join one.
    const host = await makeHost({
      files: { "/w/f.json": report() },
      ghOverrides: {
        "api -X POST repos/acme/app/pulls/7/reviews": JSON.stringify({
          html_url: "https://github.com/acme/app/pull/7#pullrequestreview-1",
        }),
      },
    });
    const [finding] = await runReview(host);
    const posted = await host.call<{ finding: FindingDto }>("postFinding", {
      findingId: finding?.id,
      mode: "review",
    });
    expect(posted.finding.postedAs).toBe("pending-review");

    const create = host.calls.find((entry) =>
      entry.args.includes("repos/acme/app/pulls/7/reviews"),
    );
    expect(create?.args).toContain("--input");
    // No `event` field: that is what makes the review PENDING rather than
    // submitted the moment it is created.
    const payload = JSON.parse(create?.stdin ?? "{}") as {
      event?: string;
      comments: Array<{ path: string; line: number; start_line?: number }>;
    };
    expect(payload.event).toBeUndefined();
    expect(payload.comments[0]?.path).toBe("src/a.ts");
    expect(payload.comments[0]?.line).toBe(12);
    expect(payload.comments[0]?.start_line).toBe(10);
  });

  it("joins the existing review rather than starting a second one", async () => {
    const host = await makeHost({
      files: { "/w/f.json": report() },
      ghOverrides: { "api graphql -f query=query": "PRR_abc" },
    });
    const [finding] = await runReview(host);
    await host.call("postFinding", { findingId: finding?.id, mode: "review" });
    expect(
      host.calls.some((entry) => entry.args.includes("repos/acme/app/pulls/7/reviews")),
    ).toBe(false);
    expect(
      host.calls.some((entry) => entry.args.join(" ").includes("addPullRequestReviewThread")),
    ).toBe(true);
  });

  it("joins a review started on GitHub since the panel last looked", async () => {
    // The panel's cached answer is minutes old by the time the user posts, and
    // acting on it would open a second draft the reviewer cannot merge back.
    const host = await makeHost({ files: { "/w/f.json": report() } });
    const [finding] = await runReview(host);
    await host.call("getPullRequest", { repo: REPO, number: 7 });
    host.setGh("api graphql -f query=query", PENDING_ID);
    const posted = await host.call<{ finding: FindingDto }>("postFinding", {
      findingId: finding?.id,
      mode: "review",
    });
    expect(posted.finding.postedAs).toBe("pending-review");
    expect(
      host.calls.some((entry) => entry.args.includes("repos/acme/app/pulls/7/reviews")),
    ).toBe(false);
  });

  it("joins a review that appeared while it was opening one", async () => {
    // Two reviewers of the same PR is one reviewer on two surfaces: the draft
    // can appear between the lookup and the create.
    const host = await makeHost({ files: { "/w/f.json": report() } });
    let raced = false;
    host.setGh("api graphql -f query=query", () => (raced ? PENDING_ID : ""));
    host.setGh("api -X POST repos/acme/app/pulls/7/reviews", () => {
      raced = true;
      throw new Error("422 one pending review per pull request");
    });
    const [finding] = await runReview(host);
    const posted = await host.call<{ finding: FindingDto }>("postFinding", {
      findingId: finding?.id,
      mode: "review",
    });
    expect(posted.finding.postedAs).toBe("pending-review");
    expect(
      host.calls.some((entry) => entry.args.join(" ").includes("addPullRequestReviewThread")),
    ).toBe(true);
  });

  it("refuses to open a review when it cannot check for one", async () => {
    // Better to make the user retry than to hand them two drafts.
    const host = await makeHost({
      files: { "/w/f.json": report() },
      ghFailures: { "api graphql -f query=query": "500" },
    });
    const [finding] = await runReview(host);
    await expect(
      host.call("postFinding", { findingId: finding?.id, mode: "review" }),
    ).rejects.toThrow(/could not look up a pending review/);
    expect((await host.findings())[0]?.state).toBe("open");
  });

  it("tells the panel when a review is already open", async () => {
    const host = await makeHost({
      ghOverrides: { "api graphql -f query=query": "PRR_abc" },
    });
    const detail = await host.call<{ hasPendingReview: boolean }>("getPullRequest", {
      repo: REPO,
      number: 7,
    });
    expect(detail.hasPendingReview).toBe(true);
  });

  it("does not re-ask GitHub for the pending review on every view", async () => {
    const host = await makeHost();
    const lookups = () =>
      host.calls.filter((entry) => entry.args.join(" ").includes("query=query")).length;
    await host.call("getPullRequest", { repo: REPO, number: 7 });
    const after = lookups();
    await host.call("getPullRequest", { repo: REPO, number: 7 });
    expect(lookups()).toBe(after);
  });

    it("explains a line GitHub will not place a thread on", async () => {
    // A null thread with no error means there is already a thread there.
    const host = await makeHost({
      files: { "/w/f.json": report() },
      ghOverrides: withPending({
        "api graphql -f query=mutation": JSON.stringify({
          data: { addPullRequestReviewThread: { thread: null } },
        }),
      }),
    });
    const [finding] = await runReview(host);
    await expect(
      host.call("postFinding", { findingId: finding?.id, mode: "inline" }),
    ).rejects.toThrow(/a comment thread already exists there/);
    // Nothing is marked posted on a failure.
    expect((await host.findings())[0]?.state).toBe("open");
  });

  it("still posts a general PR comment without consulting pending reviews", async () => {
    const host = await makeHost({
      files: { "/w/f.json": report() },
      ghOverrides: withPending(),
    });
    const [finding] = await runReview(host);
    const before = host.calls.length;
    await host.call("postFinding", { findingId: finding?.id, mode: "issue" });
    const graphqlCalls = host.calls
      .slice(before)
      .filter((entry) => entry.args.join(" ").includes("graphql"));
    expect(graphqlCalls).toEqual([]);
  });

  it("posts normally when the pending-review lookup fails", async () => {
    // The lookup is an optimisation; losing it must not block posting.
    const host = await makeHost({
      files: { "/w/f.json": report() },
      ghFailures: { "api graphql -f query=query": "500" },
    });
    const [finding] = await runReview(host);
    const posted = await host.call<{ finding: FindingDto }>("postFinding", {
      findingId: finding?.id,
      mode: "inline",
    });
    expect(posted.finding.postedAs).toBe("comment");
  });
});

describe("asking about a finding", () => {
  // One conversation per review, in the thread that produced it: it already
  // holds the PR, the diff, and the reasoning behind every finding.
  it("messages the review thread rather than spawning another one", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() } });
    const [finding] = await runReview(host);
    const first = await host.call<{ threadId: string }>("askAboutFinding", {
      findingId: finding?.id,
      question: "Is line 12 really wrong?",
    });
    const second = await host.call<{ threadId: string }>("askAboutFinding", {
      findingId: finding?.id,
      question: "What about the caller?",
    });
    expect(first.threadId).toBe("thr_1");
    expect(second.threadId).toBe("thr_1");
    // The review thread, and nothing else.
    expect(host.spawned).toHaveLength(1);
    expect(host.sent.map((entry) => entry.threadId)).toEqual(["thr_1", "thr_1"]);

    const text = host.sent[0]?.text ?? "";
    expect(text).toContain("src/a.ts:10-12");
    expect(text).toContain(FINDING.suggestedComment);
    expect(text).toContain("My question: Is line 12 really wrong?");
    expect(text).toContain("Do not post anything to GitHub");
  });

  // Each question waits its turn rather than being steered into whatever the
  // thread is answering, so rapid-fire questions get an answer each.
  it("queues the question behind any turn already running", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() } });
    const [finding] = await runReview(host);
    await host.call("askAboutFinding", { findingId: finding?.id, question: "Why?" });
    expect(host.sent[0]?.mode).toBe("queue-if-active");
  });

  it("tells the thread how to put its answer on the issue", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() } });
    const [finding] = await runReview(host);
    const { questionId } = await host.call<{ questionId: string }>("askAboutFinding", {
      findingId: finding?.id,
      question: "Why?",
    });
    const text = host.sent[0]?.text ?? "";
    expect(text).toContain(`bb code-review answer --question ${questionId} --file /w/answers/${questionId}.json`);
    expect(text).toContain(FINDING.suggestedFix);
  });

  it("shows the question on the issue while it waits for an answer", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() } });
    const [finding] = await runReview(host);
    await host.call("askAboutFinding", { findingId: finding?.id, question: "Why?" });
    const [after] = await host.findings();
    expect(after?.questions).toMatchObject([{ question: "Why?", status: "pending", answer: null }]);
  });

  it("forgets the question when it could not be sent", async () => {
    const host = await makeHost({
      files: { "/w/f.json": report() },
      missingThreadIds: ["thr_1"],
    });
    const [finding] = await runReview(host);
    await expect(
      host.call("askAboutFinding", { findingId: finding?.id, question: "Fair?" }),
    ).rejects.toThrow();
    expect((await host.findings())[0]?.questions).toEqual([]);
  });
});

describe("the review thread editing its report", () => {
  it("tells the review thread the report stays editable", async () => {
    const host = await makeHost();
    await host.call("startReview", { repo: REPO, number: 7 });
    expect(host.spawned[0]?.prompt).toContain(`bb code-review edit --review ${REVIEW_ID}`);
    expect(host.spawned[0]?.prompt).toContain(`bb code-review findings --review ${REVIEW_ID}`);
  });

  it("lists the findings with their ids and whether the reviewer edited them", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() } });
    const [finding] = await runReview(host);
    await host.call("setFindingComment", { findingId: finding?.id, comment: "Mine." });
    const result = await host.harness.behavior.runCli(["findings", "--review", REVIEW_ID]);
    expect(result.stdout).toContain(`${finding?.id}  [open, comment edited by the reviewer]  high  src/a.ts:10-12`);
    expect(result.stdout).toContain("comment: Mine.");
  });

  it("adds, revises and withdraws findings in one edit", async () => {
    const second = { ...FINDING, title: "Second", startLine: 14, endLine: 14 };
    const host = await makeHost({ files: { "/w/f.json": report([FINDING, second]) } });
    const [first, other] = await runReview(host);
    const result = await host.edit({
      add: [{ ...FINDING, title: "New problem", severity: "low", startLine: 3, endLine: 3 }],
      update: [
        {
          id: first?.id,
          note: "only the last iteration",
          severity: "nit",
          startLine: 12,
          suggestedComment: "Is the last pass intended?",
        },
      ],
      remove: [{ id: other?.id, reason: "the caller checks it" }],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toContain('Added "New problem"');
    expect(result.stdout).toContain('Updated "Off by one": severity, location, comment.');
    expect(result.stdout).toContain('Removed "Second"');

    const byTitle = new Map((await host.findings()).map((entry) => [entry.title, entry]));
    const revised = byTitle.get("Off by one");
    expect(revised).toMatchObject({
      severity: "nit",
      startLine: 12,
      suggestedComment: "Is the last pass intended?",
      revision: { note: "only the last iteration", fields: ["severity", "location", "suggestedComment"] },
    });
    expect(byTitle.get("Second")).toMatchObject({
      state: "dismissed",
      removedReason: "the caller checks it",
    });
    expect(byTitle.get("New problem")?.state).toBe("open");
    // New findings go to the end of the list rather than reshuffling it.
    expect((await host.findings()).at(-1)?.title).toBe("New problem");
  });

  it("clears the thread's reason when the reviewer restores a withdrawn finding", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() } });
    const [finding] = await runReview(host);
    await host.edit({ remove: [{ id: finding?.id, reason: "wrong" }] });
    const restored = await host.call<{ finding: FindingDto }>("setFindingState", {
      findingId: finding?.id,
      state: "open",
    });
    expect(restored.finding.removedReason).toBeNull();
  });

  it("offers a revised comment rather than overwriting the reviewer's edit", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() } });
    const [finding] = await runReview(host);
    await host.call("setFindingComment", { findingId: finding?.id, comment: "Mine." });
    const result = await host.edit({ update: [{ id: finding?.id, suggestedComment: "Theirs." }] });
    expect(result.stdout).toContain("offered beside theirs");
    const [after] = await host.findings();
    expect(after?.draftComment).toBe("Mine.");
    expect(after?.proposedComment).toBe("Theirs.");
  });

  it("refuses to move or remove a posted finding, and applies nothing", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() } });
    const [finding] = await runReview(host);
    await host.call("postFinding", { findingId: finding?.id, mode: "inline" });
    const moved = await host.edit({
      add: [{ ...FINDING, title: "Should not land" }],
      update: [{ id: finding?.id, startLine: 3 }],
    });
    expect(moved.exitCode).toBe(1);
    expect(moved.stderr).toContain("already posted");
    const removed = await host.edit({ remove: [{ id: finding?.id, reason: "x" }] });
    expect(removed.stderr).toContain("already posted");
    expect((await host.findings()).map((entry) => entry.title)).toEqual(["Off by one"]);
  });

  it("rejects an unknown id, a bad path, or an empty edit, applying nothing", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() } });
    await runReview(host);
    const unknown = await host.edit({ update: [{ id: "nope", title: "x" }] });
    expect(unknown.stderr).toContain("no finding with that id");
    const badPath = await host.edit({ add: [{ ...FINDING, file: "a.ts", title: "Bad" }] });
    expect(badPath.exitCode).toBe(1);
    expect(badPath.stderr).toContain('In "add"');
    expect(badPath.stderr).toContain("did you mean src/a.ts?");
    const empty = await host.edit({});
    expect(empty.stderr).toContain("nothing to do");
    expect((await host.findings()).map((entry) => entry.title)).toEqual(["Off by one"]);
  });
});

describe("answers to questions", () => {
  async function asked(host: Host, question = "Why?") {
    const [finding] = await runReview(host);
    const { questionId } = await host.call<{ questionId: string }>("askAboutFinding", {
      findingId: finding?.id,
      question,
    });
    return { finding: finding as FindingDto, questionId };
  }

  it("puts the answer on the issue", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() } });
    const { questionId } = await asked(host);
    const result = await host.answer(questionId, { answer: "Because **10** is inclusive." });
    expect(result.exitCode, result.stderr).toBe(0);
    const [after] = await host.findings();
    expect(after?.questions).toMatchObject([
      { status: "answered", answer: "Because **10** is inclusive.", updatedFields: [] },
    ]);
    expect(after?.suggestedComment).toBe(FINDING.suggestedComment);
  });

  it("rewrites the issue's text and its unedited comment", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() } });
    const { questionId } = await asked(host);
    const result = await host.answer(questionId, {
      answer: "It is narrower than I said.",
      summary: "Only the last iteration is off.",
      suggestedFix: "Use < on line 12 only.",
      suggestedComment: "Is the last iteration meant to run?",
    });
    expect(result.stdout).toContain("summary, suggested fix, comment");
    const [after] = await host.findings();
    expect(after?.summary).toBe("Only the last iteration is off.");
    expect(after?.suggestedFix).toBe("Use < on line 12 only.");
    expect(after?.suggestedComment).toBe("Is the last iteration meant to run?");
    expect(after?.draftComment).toBeNull();
    expect(after?.questions[0]?.updatedFields).toEqual(["summary", "suggestedFix", "suggestedComment"]);
    expect(after?.proposedComment).toBeNull();
  });

  it("offers a revised comment instead of overwriting the reviewer's edit", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() } });
    const { finding, questionId } = await asked(host);
    await host.call("setFindingComment", { findingId: finding.id, comment: "My wording." });
    await host.answer(questionId, { answer: "Yes.", suggestedComment: "Better wording." });
    const [after] = await host.findings();
    expect(after?.draftComment).toBe("My wording.");
    expect(after?.suggestedComment).toBe(FINDING.suggestedComment);
    expect(after?.proposedComment).toBe("Better wording.");

    const used = await host.call<{ finding: FindingDto }>("resolveProposedComment", {
      findingId: finding.id,
      use: true,
    });
    expect(used.finding.draftComment).toBeNull();
    expect(used.finding.suggestedComment).toBe("Better wording.");
    expect(used.finding.proposedComment).toBeNull();
  });

  it("never rewrites a comment that is already posted", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() } });
    const { finding, questionId } = await asked(host);
    await host.call("postFinding", { findingId: finding.id, mode: "inline" });
    await host.answer(questionId, { answer: "Yes.", suggestedComment: "Better wording." });
    const [after] = await host.findings();
    expect(after?.suggestedComment).toBe(FINDING.suggestedComment);
    expect(after?.proposedComment).toBe("Better wording.");
    await expect(
      host.call("resolveProposedComment", { findingId: finding.id, use: true }),
    ).rejects.toThrow(/already been posted/);
    const declined = await host.call<{ finding: FindingDto }>("resolveProposedComment", {
      findingId: finding.id,
      use: false,
    });
    expect(declined.finding.proposedComment).toBeNull();
  });

  it("lands each answer on its own issue when several are asked at once", async () => {
    const second = { ...FINDING, file: "src/a.ts", startLine: 14, endLine: 14, title: "Second" };
    const host = await makeHost({ files: { "/w/f.json": report([FINDING, second]) } });
    const [first, other] = await runReview(host);
    const a = await host.call<{ questionId: string }>("askAboutFinding", {
      findingId: first?.id,
      question: "A?",
    });
    const b = await host.call<{ questionId: string }>("askAboutFinding", {
      findingId: other?.id,
      question: "B?",
    });
    // Answered out of order, as queued turns and a user's own messages allow.
    await host.answer(b.questionId, { answer: "Answer B" });
    await host.answer(a.questionId, { answer: "Answer A" });
    const byTitle = new Map((await host.findings()).map((entry) => [entry.title, entry]));
    expect(byTitle.get(FINDING.title)?.questions.map((q) => [q.question, q.answer])).toEqual([
      ["A?", "Answer A"],
    ]);
    expect(byTitle.get("Second")?.questions.map((q) => [q.question, q.answer])).toEqual([
      ["B?", "Answer B"],
    ]);
  });

  it("rejects an answer file without an answer, saying what it should look like", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() } });
    const { questionId } = await asked(host);
    const result = await host.answer(questionId, { summary: "x" });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('"answer"');
    expect((await host.findings())[0]?.questions[0]?.status).toBe("pending");
  });

  it("rejects an unknown question id", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() } });
    await asked(host);
    const result = await host.answer("nope", { answer: "x" });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("No question with id nope");
  });

  it("drops questions about issues a re-run replaced", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() } });
    const { questionId } = await asked(host);
    await host.call("startReview", { repo: REPO, number: 7 });
    const result = await host.answer(questionId, { answer: "late" });
    expect(result.exitCode).toBe(1);
  });

  describe("when the thread stops without answering", () => {
    it("says so, with the thread's reply when only one question was waiting", async () => {
      const host = await makeHost({ files: { "/w/f.json": report() } });
      await asked(host);
      await host.idle("thr_1", "It is fine, actually.");
      await vi.waitFor(async () => {
        expect((await host.findings())[0]?.questions[0]).toMatchObject({
          status: "unanswered",
          answer: "It is fine, actually.",
        });
      });
    });

    it("leaves the reply out when it could belong to either of two questions", async () => {
      const host = await makeHost({ files: { "/w/f.json": report() } });
      const { finding } = await asked(host);
      await host.call("askAboutFinding", { findingId: finding.id, question: "And?" });
      await host.idle("thr_1", "Some reply.");
      await vi.waitFor(async () => {
        const questions = (await host.findings())[0]?.questions ?? [];
        expect(questions.map((q) => [q.status, q.answer])).toEqual([
          ["unanswered", null],
          ["unanswered", null],
        ]);
      });
    });

    it("keeps waiting while another question is queued or the thread is busy", async () => {
      const host = await makeHost({ files: { "/w/f.json": report() } });
      await asked(host);
      host.queued.set("thr_1", [{ id: "q1" }]);
      await host.idle("thr_1", "reply");
      host.queued.set("thr_1", []);
      host.threadStatus.set("thr_1", "active");
      await host.idle("thr_1", "reply");
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect((await host.findings())[0]?.questions[0]?.status).toBe("pending");
    });

    it("still takes an answer that arrives afterwards", async () => {
      const host = await makeHost({ files: { "/w/f.json": report() } });
      const { questionId } = await asked(host);
      await host.idle("thr_1", null);
      await vi.waitFor(async () => {
        expect((await host.findings())[0]?.questions[0]?.status).toBe("unanswered");
      });
      await host.answer(questionId, { answer: "Late but here." });
      expect((await host.findings())[0]?.questions[0]).toMatchObject({
        status: "answered",
        answer: "Late but here.",
      });
    });
  });

  it("quotes the user's edit when there is one", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() } });
    const [finding] = await runReview(host);
    await host.call("setFindingComment", { findingId: finding?.id, comment: "My wording." });
    await host.call("askAboutFinding", { findingId: finding?.id, question: "Fair?" });
    expect(host.sent[0]?.text).toContain("My wording.");
  });

  it("rejects an empty question instead of nudging the thread with nothing", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() } });
    const [finding] = await runReview(host);
    await expect(
      host.call("askAboutFinding", { findingId: finding?.id, question: "" }),
    ).rejects.toThrow();
    expect(host.sent).toHaveLength(0);
  });

  // Between pressing "Re-run review" and the new thread starting, the review
  // has findings (the posted and dismissed ones a re-run keeps) but no thread.
  it("says to start the review when it has no thread yet", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() } });
    const [finding] = await runReview(host);
    host.bb.storage.database().prepare(`UPDATE reviews SET thread_id = NULL`).run();
    await expect(
      host.call("askAboutFinding", { findingId: finding?.id, question: "Fair?" }),
    ).rejects.toThrow(/start the review first/);
    expect(host.sent).toHaveLength(0);
  });

  it("says to re-run the review when its thread has been deleted", async () => {
    const host = await makeHost({
      files: { "/w/f.json": report() },
      missingThreadIds: ["thr_1"],
    });
    const [finding] = await runReview(host);
    await expect(
      host.call("askAboutFinding", { findingId: finding?.id, question: "Fair?" }),
    ).rejects.toThrow(/Re-run the review/);
  });
});

/** The review-thread link fields of a pull request DTO, which is all these tests read. */
interface ThreadLinkFields {
  number: number;
  reviewThreadId: string | null;
  reviewThreadArchived: boolean;
}

describe("opening a review", () => {
  it("refuses to open a PR that has never been reviewed", async () => {
    // Opening must never start an agent run: that is what Start review is for.
    const host = await makeHost();
    await expect(host.call("openReview", { repo: REPO, number: 7 })).rejects.toThrow(
      /start a new review/i,
    );
    expect(host.spawned).toHaveLength(0);
  });

  it("refuses to open a review whose thread has been deleted", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() }, missingThreadIds: ["thr_1"] });
    await runReview(host);
    await expect(host.call("openReview", { repo: REPO, number: 7 })).rejects.toThrow(
      /start a new review/i,
    );
    expect(host.spawned).toHaveLength(1);
  });

  // Unarchiving is broken in BB, so walking the user into an archived thread
  // leaves them somewhere they cannot work. `threads.get` succeeds for an
  // archived thread, so checking only for deletion is not enough.
  it("refuses to open a review whose thread has been archived", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() }, archivedThreadIds: ["thr_1"] });
    await runReview(host);
    await expect(host.call("openReview", { repo: REPO, number: 7 })).rejects.toThrow(
      /start a new review/i,
    );
    expect(host.spawned).toHaveLength(1);
  });

  it("reports an archived review thread to the panel, with its id to link to", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() }, archivedThreadIds: ["thr_1"] });
    await runReview(host);
    const listed = await host.call<{ pullRequests: ThreadLinkFields[] }>("listPullRequests", {
      repo: REPO,
      filter: { kind: "all" },
    });
    expect(listed.pullRequests.find((pr) => pr.number === 7)).toMatchObject({
      reviewThreadId: "thr_1",
      reviewThreadArchived: true,
    });
    const one = await host.call<{ pullRequest: ThreadLinkFields | null }>("getPullRequest", {
      repo: REPO,
      number: 7,
    });
    expect(one.pullRequest?.reviewThreadArchived).toBe(true);
  });

  // BB leaves hidden threads out of a listing unless asked for them, and a
  // review thread can be hidden as well as archived.
  it("reports an archived review thread that is also hidden", async () => {
    const host = await makeHost({
      files: { "/w/f.json": report() },
      archivedThreadIds: ["thr_1"],
      hiddenThreadIds: ["thr_1"],
    });
    await runReview(host);
    const listed = await host.call<{ pullRequests: ThreadLinkFields[] }>("listPullRequests", {
      repo: REPO,
      filter: { kind: "all" },
    });
    expect(listed.pullRequests.find((pr) => pr.number === 7)).toMatchObject({
      reviewThreadId: "thr_1",
      reviewThreadArchived: true,
    });
  });

  // The bulk lookup is an optimisation. Losing it must cost the flag, not the list.
  it("still lists pull requests when the archived-thread lookup fails", async () => {
    const host = await makeHost({
      files: { "/w/f.json": report() },
      archivedThreadIds: ["thr_1"],
      archivedListError: "host unreachable",
    });
    await runReview(host);
    const listed = await host.call<{ pullRequests: ThreadLinkFields[] }>("listPullRequests", {
      repo: REPO,
      filter: { kind: "all" },
    });
    expect(listed.pullRequests.find((pr) => pr.number === 7)).toMatchObject({
      reviewThreadArchived: false,
    });
    // The per-thread check still refuses, so the user cannot be walked into it.
    await expect(host.call("openReview", { repo: REPO, number: 7 })).rejects.toThrow(
      /start a new review/i,
    );
  });

  it("leaves a live review thread unflagged", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() }, archivedThreadIds: [] });
    await runReview(host);
    const listed = await host.call<{ pullRequests: ThreadLinkFields[] }>("listPullRequests", {
      repo: REPO,
      filter: { kind: "all" },
    });
    expect(listed.pullRequests.find((pr) => pr.number === 7)).toMatchObject({
      reviewThreadId: "thr_1",
      reviewThreadArchived: false,
    });
    await expect(host.call("openReview", { repo: REPO, number: 7 })).resolves.toMatchObject({
      threadId: "thr_1",
    });
  });

  it("reuses a finished review's thread instead of running the agent again", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() } });
    await runReview(host);
    const opened = await host.call<{ threadId: string }>("openReview", { repo: REPO, number: 7 });
    expect(opened.threadId).toBe("thr_1");
    expect(host.spawned).toHaveLength(1);
  });

  it("puts the review tab on the thread it starts, so Start review lands on it", async () => {
    const host = await makeHost();
    const { review } = await host.call<{ review: ReviewDto }>("startReview", {
      repo: REPO,
      number: 7,
    });
    expect(review.threadId).toBe("thr_1");
    expect(host.tabsOf("thr_1")).toEqual([
      {
        // BB's own id for this tab when opened with no params, so the
        // header's open focuses it rather than adding a second copy.
        id: "plugin-panel:code-review%3Areview%3A:none",
        kind: "plugin-panel",
        pluginId: "code-review",
        actionId: "review",
        title: "Code review",
        paramsJson: null,
      },
    ]);
  });

  it("keeps the tabs already on the thread, appending its own after them", async () => {
    const host = await makeHost();
    await host.call("startReview", { repo: REPO, number: 7 });
    // A terminal the user opened themselves must survive the open.
    host.seedTabs("thr_1", [{ id: "t1", kind: "terminal", terminalId: "term_1" }]);
    await host.call("openReview", { repo: REPO, number: 7 });
    expect(host.tabsOf("thr_1").map((tab) => tab.kind)).toEqual(["terminal", "plugin-panel"]);
  });

  it("writes the tab once, however many times the review is opened", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() } });
    await runReview(host);
    await host.call("openReview", { repo: REPO, number: 7 });
    await host.call("openReview", { repo: REPO, number: 7 });
    expect(host.tabsOf("thr_1")).toHaveLength(1);
  });

  it("folds the copies older versions left into the one fixed tab", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() } });
    await runReview(host);
    const fixed = host.tabsOf("thr_1")[0];
    const params = JSON.stringify({ repo: REPO, number: 7 });
    const legacy = (id: string) => ({
      id,
      kind: "plugin-panel",
      pluginId: "code-review",
      actionId: "review",
      title: "Code review",
      paramsJson: params,
    });
    const terminal = { id: "t1", kind: "terminal", terminalId: "term_1" };
    // What earlier versions left behind: the server's copy, then BB's copy of
    // the same PR-carrying tab.
    host.seedTabs("thr_1", [
      terminal,
      legacy("code-review-review-acme-app-7"),
      legacy(`plugin-panel:${encodeURIComponent(`code-review:review:${params}`)}:none`),
    ]);
    await host.call("openReview", { repo: REPO, number: 7 });
    expect(host.tabsOf("thr_1")).toEqual([terminal, fixed]);
  });

  it("leaves another plugin's tabs alone", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() } });
    await runReview(host);
    const other = { ...host.tabsOf("thr_1")[0], id: "other-tab", pluginId: "pr-manager" };
    host.seedTabs("thr_1", [other]);
    await host.call("openReview", { repo: REPO, number: 7 });
    expect(host.tabsOf("thr_1").map((tab) => tab.id)).toEqual([
      "other-tab",
      "plugin-panel:code-review%3Areview%3A:none",
    ]);
  });

  it("retries once when someone else changed the tabs in between", async () => {
    const host = await makeHost({ tabUpdateConflicts: 1 });
    await host.call("startReview", { repo: REPO, number: 7 });
    expect(host.tabsOf("thr_1")).toHaveLength(1);
  });

  it("still starts the review when the tab cannot be written at all", async () => {
    const host = await makeHost({ tabUpdateConflicts: 5 });
    const { review } = await host.call<{ review: ReviewDto }>("startReview", {
      repo: REPO,
      number: 7,
    });
    // A missing tab is cosmetic; losing the review would not be.
    expect(review.threadId).toBe("thr_1");
    expect(host.tabsOf("thr_1")).toHaveLength(0);
  });

  it("tells the tab which review a thread belongs to", async () => {
    const host = await makeHost();
    await host.call("startReview", { repo: REPO, number: 7 });
    expect(await host.call("getReviewForThread", { threadId: "thr_1" })).toEqual({
      repo: REPO,
      number: 7,
    });
    expect(await host.call("getReviewForThread", { threadId: "thr_other" })).toBeNull();
  });
});

describe("the review thread's own lifecycle", () => {
  it("is an ordinary visible thread, because it is where the work happens", async () => {
    const host = await makeHost();
    await host.call("startReview", { repo: REPO, number: 7 });
    // Hidden would keep it out of the sidebar, and out of reach.
    expect(host.spawned[0]?.visibility).toBeNull();
  });

  it("is never archived under the user, however the review ends", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() } });
    await runReview(host);
    // The PR list is where the old sweep ran; refreshing it must not touch
    // a thread the user may be standing in.
    await host.call("listPullRequests", { repo: REPO, filter: { kind: "all" }, refresh: true });
    expect(host.harness.inspection.sdk.callsTo("threads.archive")).toEqual([]);
  });
});

describe("review threads that end without reporting", () => {
  it("marks a running review failed when its thread goes idle", async () => {
    const host = await makeHost();
    const { review } = await host.call<{ review: ReviewDto }>("startReview", {
      repo: REPO,
      number: 7,
    });
    await host.harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: review.threadId as string }),
      lastAssistantText: "I gave up",
    });
    const after = await host.review();
    expect(after.status).toBe("failed");
    expect(after.error).toContain("without submitting findings");
  });

  it("leaves a review that already reported alone when its thread goes idle", async () => {
    // Ordering matters: the agent submits, then its turn ends. The idle event
    // must not overwrite a good result with a failure.
    const host = await makeHost({ files: { "/w/f.json": report() } });
    await runReview(host);
    await host.harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "thr_1" }),
      lastAssistantText: "done",
    });
    expect((await host.review()).status).toBe("reported");
  });

  it("ignores idle events for threads it does not own", async () => {
    const host = await makeHost();
    await host.harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "thr_unrelated" }),
      lastAssistantText: "done",
    });
    expect(host.harness.logEntries.some((entry) => entry.level === "error")).toBe(false);
  });
});

describe("the agent-facing CLI", () => {
  it("prints usage and the schema", async () => {
    const { harness } = await makeHost();
    expect((await harness.behavior.runCli([])).stdout).toContain("bb code-review submit");
    expect((await harness.behavior.runCli(["schema"])).stdout).toContain('"suggestedComment"');
  });

  it("tells the agent how to recover from a wrong review id", async () => {
    const { harness } = await makeHost({ files: { "/w/f.json": report() } });
    const result = await harness.behavior.runCli([
      "submit", "--review", "acme/app#404", "--file", "/w/f.json",
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("No review with id acme/app#404");
  });

  it("reports an unreadable file as an error, not a crash", async () => {
    const host = await makeHost();
    await host.call("startReview", { repo: REPO, number: 7 });
    const result = await host.submit("/w/missing.json");
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Could not read");
  });

  it("accepts --flag=value as well as --flag value", async () => {
    const { harness } = await makeHost();
    const result = await harness.behavior.runCli(["submit", "--review=acme/app#7"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Usage:");
  });

  it("prints a review's context for an agent that lost the prompt", async () => {
    const host = await makeHost();
    await host.call("startReview", { repo: REPO, number: 7 });
    const result = await host.harness.behavior.runCli([
      "context", "--review", REVIEW_ID, "--json",
    ]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout ?? "").skills).toEqual(["code-review"]);
  });
});

describe("serving the PR to the review agent", () => {
  it("fetches the PR once, at review start, and serves it without gh", async () => {
    const host = await makeHost();
    await host.call("startReview", { repo: REPO, number: 7 });
    const ghCallsAfterStart = host.calls.length;

    const context = await host.harness.behavior.runCli(["context", "--review", REVIEW_ID]);
    const diff = await host.harness.behavior.runCli(["diff", "--review", REVIEW_ID]);
    const files = await host.harness.behavior.runCli(["files", "--review", REVIEW_ID]);

    expect(context.exitCode, context.stderr).toBe(0);
    expect(diff.exitCode).toBe(0);
    expect(files.exitCode).toBe(0);
    // The whole point: reading the PR costs the agent no GitHub access at all.
    expect(host.calls.length).toBe(ghCallsAfterStart);
  });

  it("gives the agent the description, discussion, and inline review comments", async () => {
    const host = await makeHost();
    await host.call("startReview", { repo: REPO, number: 7 });
    const result = await host.harness.behavior.runCli(["context", "--review", REVIEW_ID]);
    expect(result.stdout).toContain("Why this change exists.");
    expect(result.stdout).toContain("Looks good.");
    expect(result.stdout).toContain("sam on src/a.ts:11");
    expect(result.stdout).toContain("Head commit: sha7");
  });

  it("still starts the review when the repo refuses the review-comments endpoint", async () => {
    // That endpoint is optional; losing it must not cost the whole review.
    const host = await makeHost({ ghFailures: { "api --paginate repos": "403" } });
    await host.call("startReview", { repo: REPO, number: 7 });
    const result = await host.harness.behavior.runCli(["context", "--review", REVIEW_ID]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).not.toContain("Existing review comments");
  });

  it("prints the whole diff when it fits", async () => {
    const host = await makeHost();
    await host.call("startReview", { repo: REPO, number: 7 });
    const result = await host.harness.behavior.runCli(["diff", "--review", REVIEW_ID]);
    expect(result.stdout).toContain("diff --git a/src/a.ts b/src/a.ts");
    expect(result.stdout).toContain("+b");
  });

  it("pages a diff too large to print, rather than being rejected for size", async () => {
    // The host rejects an over-budget CLI result atomically, so an unpaged
    // giant diff would tell the agent nothing at all.
    const huge = [
      `diff --git a/big.ts b/big.ts\n+${"x".repeat(900_000)}`,
      "diff --git a/small.ts b/small.ts\n+ok",
    ].join("\n");
    const host = await makeHost({ ghOverrides: { "pr diff": huge } });
    await host.call("startReview", { repo: REPO, number: 7 });

    const listed = await host.harness.behavior.runCli(["diff", "--review", REVIEW_ID]);
    expect(listed.exitCode).toBe(0);
    expect(listed.stdout).toContain("too large");
    expect(listed.stdout).toContain("--file big.ts");
    expect(listed.stdout).toContain("--file small.ts");

    const one = await host.harness.behavior.runCli([
      "diff", "--review", REVIEW_ID, "--file", "small.ts",
    ]);
    expect(one.stdout).toContain("+ok");
    expect(one.stdout).not.toContain("xxxx");
  });

  it("truncates a single oversized file instead of failing", async () => {
    const host = await makeHost({
      ghOverrides: { "pr diff": `diff --git a/big.ts b/big.ts\n+${"x".repeat(900_000)}` },
    });
    await host.call("startReview", { repo: REPO, number: 7 });
    const result = await host.harness.behavior.runCli([
      "diff", "--review", REVIEW_ID, "--file", "big.ts",
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("[truncated");
    expect(Buffer.byteLength(result.stdout ?? "", "utf8")).toBeLessThan(1_048_576);
  });

  it("names the real files when asked for one that is not in the diff", async () => {
    const host = await makeHost();
    await host.call("startReview", { repo: REPO, number: 7 });
    const result = await host.harness.behavior.runCli([
      "diff", "--review", REVIEW_ID, "--file", "nope.ts",
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("not in this pull request's diff");
    expect(result.stderr).toContain("src/a.ts");
  });

  it("lists the changed files with their line counts", async () => {
    const host = await makeHost();
    await host.call("startReview", { repo: REPO, number: 7 });
    const result = await host.harness.behavior.runCli(["files", "--review", REVIEW_ID]);
    expect(result.stdout).toContain("src/a.ts  +3 -1");
  });

  it("tells the agent to re-run the review when there is no snapshot", async () => {
    const host = await makeHost();
    const result = await host.harness.behavior.runCli(["diff", "--review", REVIEW_ID]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Re-run the review");
  });

  it("refuses to start a review it cannot fetch, instead of spawning a blind agent", async () => {
    const host = await makeHost({ ghFailures: { "pr diff": "network down" } });
    await expect(host.call("startReview", { repo: REPO, number: 7 })).rejects.toThrow(
      /network down/,
    );
    expect(host.spawned).toHaveLength(0);
  });
});

describe("the code an issue points at", () => {
  it("returns the finding's own site with real file line numbers", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() } });
    const [finding] = await runReview(host);
    const code = await host.call<{
      prUrl: string;
      locations: Array<{
        file: string;
        firstLine: number;
        lines: string[];
        isPrimary: boolean;
        diffUrl: string;
        error: string | null;
      }>;
    }>("getFindingCode", { findingId: finding?.id, context: 2 });

    expect(code.prUrl).toBe("https://github.com/acme/app/pull/7");
    const primary = code.locations.find((location) => location.isPrimary);
    expect(primary?.file).toBe("src/a.ts");
    // Cited lines are 10-12, context 2, so the window starts at line 8.
    expect(primary?.firstLine).toBe(8);
    expect(primary?.lines[0]).toBe("line 8");
    expect(primary?.lines.at(-1)).toBe("line 14");
    expect(primary?.error).toBeNull();
  });

  // The snippet is the file at the reviewed commit, not a patch, so the change
  // has to be mapped onto it or the reader cannot tell new code from old.
  it("marks which of the returned lines the pull request added and deleted", async () => {
    const host = await makeHost({
      files: { "/w/f.json": report() },
      ghOverrides: {
        // Line 10 replaced; line 11 added outright.
        "pr diff": [
          "diff --git a/src/a.ts b/src/a.ts",
          "--- a/src/a.ts",
          "+++ b/src/a.ts",
          "@@ -9,3 +9,4 @@",
          " line 9",
          "-line 10 before",
          "+line 10",
          "+line 11",
          " line 12",
        ].join("\n"),
      },
    });
    const [finding] = await runReview(host);
    const code = await host.call<{
      locations: Array<{
        file: string;
        isPrimary: boolean;
        inDiff: boolean;
        addedLines: number[];
        removals: Array<{ afterLine: number; lines: string[] }>;
      }>;
    }>("getFindingCode", { findingId: finding?.id, context: 2 });

    const primary = code.locations.find((location) => location.isPrimary);
    expect(primary?.inDiff).toBe(true);
    expect(primary?.addedLines).toEqual([10, 11]);
    expect(primary?.removals).toEqual([{ afterLine: 9, lines: ["line 10 before"] }]);
  });

  it("says a referenced file the pull request never touched is not in it", async () => {
    const host = await makeHost({
      files: {
        "/w/f.json": report([
          { ...FINDING, references: [{ file: "src/ref.ts", startLine: 5, endLine: 5, note: "" }] },
        ]),
      },
    });
    const [finding] = await runReview(host);
    const code = await host.call<{
      locations: Array<{ file: string; inDiff: boolean; addedLines: number[] }>;
    }>("getFindingCode", { findingId: finding?.id, context: 1 });

    const reference = code.locations.find((location) => location.file === "src/ref.ts");
    // The stubbed diff only touches src/a.ts, so this is untouched context.
    expect(reference?.inDiff).toBe(false);
    expect(reference?.addedLines).toEqual([]);
  });

  it("marks a referenced file the pull request does change, too", async () => {
    const host = await makeHost({
      files: {
        "/w/f.json": report([
          { ...FINDING, references: [{ file: "src/other.ts", startLine: 5, endLine: 5, note: "" }] },
        ]),
      },
      ghOverrides: {
        "pr diff": [
          "diff --git a/src/a.ts b/src/a.ts",
          "--- a/src/a.ts",
          "+++ b/src/a.ts",
          "@@ -1,2 +1,2 @@",
          " line 1",
          "+line 2",
          "diff --git a/src/other.ts b/src/other.ts",
          "--- a/src/other.ts",
          "+++ b/src/other.ts",
          "@@ -4,2 +4,3 @@",
          " line 4",
          "-line 5 before",
          "+line 5",
          " line 6",
        ].join("\n"),
      },
    });
    const [finding] = await runReview(host);
    const code = await host.call<{
      locations: Array<{
        file: string;
        inDiff: boolean;
        addedLines: number[];
        removals: Array<{ afterLine: number; lines: string[] }>;
      }>;
    }>("getFindingCode", { findingId: finding?.id, context: 2 });

    const reference = code.locations.find((location) => location.file === "src/other.ts");
    expect(reference?.inDiff).toBe(true);
    expect(reference?.addedLines).toEqual([5]);
    expect(reference?.removals).toEqual([{ afterLine: 4, lines: ["line 5 before"] }]);
  });

  it("only reports changes inside the window it returned", async () => {
    const host = await makeHost({
      files: { "/w/f.json": report() },
      ghOverrides: {
        "pr diff": [
          "diff --git a/src/a.ts b/src/a.ts",
          "--- a/src/a.ts",
          "+++ b/src/a.ts",
          "@@ -1,2 +1,2 @@",
          " line 1",
          "+line 2",
          "@@ -10,1 +11,2 @@",
          " line 11",
          "+line 12",
        ].join("\n"),
      },
    });
    const [finding] = await runReview(host);
    const code = await host.call<{ locations: Array<{ isPrimary: boolean; addedLines: number[] }> }>(
      "getFindingCode",
      { findingId: finding?.id, context: 2 },
    );
    // The window is lines 8-14, so the addition at line 2 is not in it.
    const primary = code.locations.find((location) => location.isPrimary);
    expect(primary?.addedLines).toEqual([12]);
  });

  it("anchors the GitHub link at the file and line, the way GitHub does", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() } });
    const [finding] = await runReview(host);
    const code = await host.call<{ locations: Array<{ diffUrl: string }> }>("getFindingCode", {
      findingId: finding?.id,
    });
    // GitHub anchors a PR file by sha256 of its repo-relative path.
    const digest = createHash("sha256").update("src/a.ts").digest("hex");
    expect(code.locations[0]?.diffUrl).toBe(
      `https://github.com/acme/app/pull/7/files#diff-${digest}R10`,
    );
  });

  it("clamps the window to the start of the file", async () => {
    const host = await makeHost({
      files: { "/w/f.json": report([{ ...FINDING, startLine: 1, endLine: 1 }]) },
    });
    const [finding] = await runReview(host);
    const code = await host.call<{
      locations: Array<{ firstLine: number; hasMoreAbove: boolean; hasMoreBelow: boolean }>;
    }>("getFindingCode", { findingId: finding?.id, context: 5 });
    expect(code.locations[0]?.firstLine).toBe(1);
    expect(code.locations[0]?.hasMoreAbove).toBe(false);
    expect(code.locations[0]?.hasMoreBelow).toBe(true);
  });

  it("also shows files the comment cited in passing", async () => {
    // A comment regularly names another file mid-sentence, and that code is
    // worth showing even without a `references` entry for it.
    const host = await makeHost({
      files: {
        "/w/f.json": report([
          { ...FINDING, suggestedComment: "This contradicts src/other.ts:20-22, which retries." },
        ]),
      },
    });
    const [finding] = await runReview(host);
    const code = await host.call<{ locations: Array<{ file: string; isPrimary: boolean }> }>(
      "getFindingCode",
      { findingId: finding?.id },
    );
    expect(code.locations.map((location) => location.file)).toEqual([
      "src/a.ts",
      "src/other.ts",
    ]);
    expect(code.locations[1]?.isPrimary).toBe(false);
  });

it("expands a bare filename the agent cited into the PR's real path", async () => {
    const host = await makeHost({
      files: {
        "/w/f.json": report([
          { ...FINDING, suggestedComment: "Unlike a.ts:4, which retries." },
        ]),
      },
    });
    const [finding] = await runReview(host);
    const code = await host.call<{
      locations: Array<{ file: string; startLine: number | null }>;
    }>("getFindingCode", { findingId: finding?.id });
    // "a.ts:4" resolves against the PR's own file list to src/a.ts, and stays
    // a separate location because it points at a different line.
    expect(code.locations.map((location) => location.file)).toEqual(["src/a.ts", "src/a.ts"]);
    expect(code.locations.map((location) => location.startLine)).toEqual([10, 4]);
  });

  it("explains a cited file that is not in the repo, without the raw gh error", async () => {
    const host = await makeHost({
      files: {
        "/w/f.json": report([{ ...FINDING, suggestedComment: "See made/up/thing.ts:9 for the pattern." }]),
      },
      ghFailures: { "api repos/acme/app/contents/made/up/thing.ts": "gh: Not Found (HTTP 404)" },
    });
    const [finding] = await runReview(host);
    const code = await host.call<{ locations: Array<{ file: string; error: string | null }> }>(
      "getFindingCode",
      { findingId: finding?.id },
    );
    const missing = code.locations.find((location) => location.file === "made/up/thing.ts");
    expect(missing?.error).toContain("is not in the repository at");
    expect(missing?.error).not.toContain("gh:");
  });

  it("does not show one line twice when the finding cites it two ways", async () => {
    const host = await makeHost({
      files: {
        "/w/f.json": report([
          { ...FINDING, suggestedComment: "Also written as a.ts:10 elsewhere in this text." },
        ]),
      },
    });
    const [finding] = await runReview(host);
    const code = await host.call<{ locations: Array<{ file: string; startLine: number }> }>(
      "getFindingCode",
      { findingId: finding?.id },
    );
    expect(code.locations).toHaveLength(1);
    expect(code.locations[0]?.file).toBe("src/a.ts");
  });

  it("resolves a citation to code outside the PR using the repo tree", async () => {
    const host = await makeHost({
      files: {
        "/w/f.json": report([{ ...FINDING, suggestedComment: "Unlike outside.ts:3, which retries." }]),
      },
    });
    const [finding] = await runReview(host);
    const code = await host.call<{ locations: Array<{ file: string }> }>("getFindingCode", {
      findingId: finding?.id,
    });
    expect(code.locations.map((location) => location.file)).toContain("vendor/outside.ts");
  });

  it("does not read the repo tree when every citation is a PR file", async () => {
    // The tree is a whole extra API call; showing code is only worth it on a
    // miss. (Submit reads it once to validate paths, hence the baseline.)
    const host = await makeHost({ files: { "/w/f.json": report() } });
    const [finding] = await runReview(host);
    const treeCalls = () =>
      host.calls.filter((entry) => entry.args.join(" ").includes("/git/trees/")).length;
    const before = treeCalls();
    await host.call("getFindingCode", { findingId: finding?.id });
    expect(treeCalls()).toBe(before);
  });

    it("shows an explicit reference with the note that explains it", async () => {
    const host = await makeHost({
      files: {
        "/w/f.json": report([
          {
            ...FINDING,
            references: [
              { file: "src/ref.ts", startLine: 5, endLine: 6, note: "the pattern to match" },
            ],
          },
        ]),
      },
    });
    const [finding] = await runReview(host);
    const code = await host.call<{ locations: Array<{ file: string; note: string }> }>(
      "getFindingCode",
      { findingId: finding?.id },
    );
    expect(code.locations[1]?.file).toBe("src/ref.ts");
    expect(code.locations[1]?.note).toBe("the pattern to match");
  });

  it("reports a file it cannot read as a note, not a failed request", async () => {
    const host = await makeHost({
      files: { "/w/f.json": report() },
      ghFailures: { "api repos/acme/app/contents": "404 Not Found" },
    });
    const [finding] = await runReview(host);
    const code = await host.call<{ locations: Array<{ error: string | null; lines: string[] }> }>(
      "getFindingCode",
      { findingId: finding?.id },
    );
    expect(code.locations[0]?.error).toContain("is not in the repository at");
    expect(code.locations[0]?.lines).toEqual([]);
  });

  it("fetches each file once and serves the rest from cache", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() } });
    const [finding] = await runReview(host);
    const contentCalls = () =>
      host.calls.filter((entry) => entry.args.join(" ").includes("/contents/")).length;
    await host.call("getFindingCode", { findingId: finding?.id });
    const afterFirst = contentCalls();
    expect(afterFirst).toBeGreaterThan(0);
    await host.call("getFindingCode", { findingId: finding?.id, context: 25 });
    expect(contentCalls()).toBe(afterFirst);
  });

  it("drops cached file bodies when the review is re-run", async () => {
    // A re-run may sit on a newer commit, where the same path has other lines.
    const host = await makeHost({ files: { "/w/f.json": report() } });
    const [finding] = await runReview(host);
    await host.call("getFindingCode", { findingId: finding?.id });
    const before = host.calls.filter((entry) => entry.args.join(" ").includes("/contents/")).length;
    await runReview(host);
    const [refreshed] = await host.findings();
    await host.call("getFindingCode", { findingId: refreshed?.id });
    expect(
      host.calls.filter((entry) => entry.args.join(" ").includes("/contents/")).length,
    ).toBeGreaterThan(before);
  });
});

describe("a review with no stored commit", () => {
  /** Drop the snapshot, the way a review from before snapshots existed has none. */
  function forgetSnapshot(host: Host) {
    host.bb.storage.database().prepare(`DELETE FROM review_context`).run();
  }

  it("fetches the code rather than making the user re-run the review", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() } });
    const [finding] = await runReview(host);
    forgetSnapshot(host);

    const code = await host.call<{
      isReviewedCommit: boolean;
      headSha: string;
      locations: Array<{ lines: string[]; error: string | null }>;
    }>("getFindingCode", { findingId: finding?.id, context: 2 });

    expect(code.locations[0]?.error).toBeNull();
    expect(code.locations[0]?.lines.length).toBeGreaterThan(0);
    expect(code.headSha).toBe("sha7");
  });

  it("says the code is not the commit that was reviewed", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() } });
    const [finding] = await runReview(host);
    forgetSnapshot(host);
    const code = await host.call<{ isReviewedCommit: boolean }>("getFindingCode", {
      findingId: finding?.id,
    });
    expect(code.isReviewedCommit).toBe(false);
  });

  it("reports the reviewed commit as such when it was recorded", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() } });
    const [finding] = await runReview(host);
    const code = await host.call<{ isReviewedCommit: boolean }>("getFindingCode", {
      findingId: finding?.id,
    });
    expect(code.isReviewedCommit).toBe(true);
  });

  it("re-fetches only once, then serves the recovered snapshot", async () => {
    const host = await makeHost({ files: { "/w/f.json": report() } });
    const [finding] = await runReview(host);
    forgetSnapshot(host);
    await host.call("getFindingCode", { findingId: finding?.id });
    const after = host.calls.filter((entry) => entry.args.join(" ").startsWith("pr diff")).length;
    await host.call("getFindingCode", { findingId: finding?.id, context: 25 });
    expect(host.calls.filter((entry) => entry.args.join(" ").startsWith("pr diff")).length).toBe(
      after,
    );
  });
});

describe("the panel's remembered state", () => {
  it("starts empty and round-trips what the panel saves", async () => {
    const host = await makeHost();
    expect(await host.call("getPanelState", null)).toEqual({
      repo: null,
      filter: null,
      sidePane: null,
      diffFile: null,
      diffUrl: null,
    });

    await host.call("setPanelState", { repo: REPO, filter: { kind: "team", teamSlug: "acme/core" } });
    expect(await host.call("getPanelState", null)).toEqual({
      repo: REPO,
      filter: { kind: "team", teamSlug: "acme/core" },
      sidePane: null,
      diffFile: null,
      diffUrl: null,
    });
  });

  it("overwrites rather than accumulating", async () => {
    const host = await makeHost();
    await host.call("setPanelState", { repo: REPO, filter: { kind: "mine" } });
    await host.call("setPanelState", { repo: "acme/other", filter: { kind: "all" } });
    expect(await host.call("getPanelState", null)).toEqual({
      repo: "acme/other",
      filter: { kind: "all" },
      sidePane: null,
      diffFile: null,
      diffUrl: null,
    });
  });

  // The pull request list and the side pane write this row independently, so
  // neither may flatten a field it does not own.
  it("patches the fields it is given and leaves the rest alone", async () => {
    const host = await makeHost();
    await host.call("setPanelState", { repo: REPO, filter: { kind: "mine" } });
    await host.call("setPanelState", { sidePane: "discussion" });
    expect(await host.call("getPanelState", null)).toEqual({
      repo: REPO,
      filter: { kind: "mine" },
      sidePane: "discussion",
      diffFile: null,
      diffUrl: null,
    });

    await host.call("setPanelState", { filter: { kind: "all" } });
    expect(await host.call("getPanelState", null)).toEqual({
      repo: REPO,
      filter: { kind: "all" },
      sidePane: "discussion",
      diffFile: null,
      diffUrl: null,
    });

    // An explicit null still clears, which is how "nothing chosen" is stored.
    await host.call("setPanelState", { repo: null });
    expect(await host.call("getPanelState", null)).toMatchObject({ repo: null });
  });

  it("ignores a stored filter a newer build no longer understands", async () => {
    const host = await makeHost();
    await host.call("setPanelState", { repo: REPO, filter: { kind: "mine" } });
    host.bb.storage.database().prepare(`UPDATE panel_state SET filter = ?`).run('{"kind":"gone"}');
    expect(await host.call("getPanelState", null)).toEqual({
      repo: REPO,
      filter: null,
      sidePane: null,
      diffFile: null,
      diffUrl: null,
    });
  });
});

describe("the suggested fix", () => {
  it("survives a report round trip, column drop and all", async () => {
    // The column was dropped by a shipped migration and re-added by
    // ensureColumn, so a plain round trip is the thing worth asserting.
    const host = await makeHost({ files: { "/w/f.json": report() } });
    const [finding] = await runReview(host);
    expect(finding?.suggestedFix).toBe("Use < instead of <=.");
  });

  it("comes back empty when the agent offered none, rather than failing", async () => {
    const withoutFix = { ...FINDING };
    delete (withoutFix as { suggestedFix?: string }).suggestedFix;
    const host = await makeHost({ files: { "/w/f.json": report([withoutFix]) } });
    const [finding] = await runReview(host);
    expect(finding?.suggestedFix).toBe("");
  });

  it("asks the agent for it in the prompt and the schema", async () => {
    const host = await makeHost();
    await host.call("startReview", { repo: REPO, number: 7 });
    expect(host.spawned[0]?.prompt).toContain("suggestedFix");
    expect((await host.harness.behavior.runCli(["schema"])).stdout).toContain('"suggestedFix"');
  });
});

describe("registrations", () => {
  it("registers the panel's data plane, the CLI, and the idle handler", async () => {
    const { harness } = await makeHost();
    for (const method of [
      "status",
      "listPullRequests",
      "getPullRequest",
      "startReview",
      "setFindingComment",
      "setFindingState",
      "postFinding",
      "askAboutFinding",
      "resolveProposedComment",
      "openReview",
      "getReviewForThread",
    ]) {
      expect(harness.registrations.rpcMethods).toContain(method);
    }
    expect(harness.registrations.cli?.name).toBe("code-review");
    expect(harness.registrations.cli?.commands?.map((entry) => entry.name)).toEqual([
      "context",
      "diff",
      "files",
      "schema",
      "submit",
      "findings",
      "edit",
      "answer",
    ]);
    for (const method of ["getFindingCode", "getPanelState", "setPanelState"]) {
      expect(harness.registrations.rpcMethods).toContain(method);
    }
    // The four-view side tab is gone, and so is the data plane only it used.
    for (const method of ["getReviewThread", "getPullRequestView", "getPullRequestPatch"]) {
      expect(harness.registrations.rpcMethods).not.toContain(method);
    }
    expect(harness.registrations.threadEventHandlers["thread.idle"]).toBe(1);
  });
});

describe("getReviewModel", () => {
  const projectDefaultModel = {
    providerId: "claude-code",
    model: "claude-opus-5-5",
    reasoningLevel: "high",
    serviceTier: "default",
    permissionMode: "auto",
  } as const;

  it("shows the project's default until a model is chosen", async () => {
    const { call } = await makeHost({ projectDefaultModel });
    expect(await call("getReviewModel", { repo: REPO })).toEqual({
      providerId: "claude-code",
      model: "claude-opus-5-5",
      reasoningLevel: "high",
      serviceTier: "default",
    });
  });

  it("has nothing to show when the project has no default either", async () => {
    const { call } = await makeHost();
    expect(await call("getReviewModel", { repo: REPO })).toBeNull();
    expect(await call("getReviewModel", { repo: null })).toBeNull();
  });

  it("returns the chosen model over the project's default", async () => {
    const { call } = await makeHost({ projectDefaultModel });
    const chosen = { providerId: "codex", model: "gpt-6-astra", reasoningLevel: "xhigh" };
    await call("setReviewModel", chosen);
    expect(await call("getReviewModel", { repo: REPO })).toEqual(chosen);
    expect(await call("getReviewModel", { repo: null })).toEqual(chosen);
  });
});
