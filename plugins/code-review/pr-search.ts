// Searching the pull request list, the way the PR manager plugin's search works:
// every word typed must appear somewhere in the pull request, case-insensitively,
// so adding words narrows the list rather than widening it.

interface SearchablePullRequest {
  repo: string;
  number: number;
  title: string;
  author: string;
  headRefName: string;
  baseRefName: string;
  labels: readonly string[];
  reviewRequests: ReadonlyArray<{ login: string | null; teamSlug: string | null }>;
}

export function searchPullRequests<T extends SearchablePullRequest>(prs: readonly T[], query: string): T[] {
  const terms = query.toLowerCase().split(/\s+/).filter((term) => term !== "");
  if (terms.length === 0) return [...prs];
  return prs.filter((pr) => {
    const requested = pr.reviewRequests.map((request) => request.login ?? request.teamSlug ?? "");
    const haystack = [
      `${pr.repo}#${pr.number}`, pr.title, pr.author, pr.headRefName, pr.baseRefName, ...pr.labels, ...requested,
    ].join(" ").toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}
