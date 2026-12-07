import { describe, expect, it } from "vitest";
import { searchPullRequests } from "./pr-search";

const pr = (overrides: Partial<Parameters<typeof searchPullRequests>[0][number]> = {}) => ({
  repo: "wearenewpublic/psi-product", number: 5898, title: "Support translated comment text", author: "dan",
  headRefName: "orpc-translations", baseRefName: "main", labels: [] as string[],
  reviewRequests: [] as Array<{ login: string | null; teamSlug: string | null }>, ...overrides,
});

describe("searchPullRequests", () => {
  const prs = [
    pr({ number: 5898 }),
    pr({ number: 5622, title: "Unify voting onto a generic vote resource", headRefName: "vote-resource", author: "tilgovi",
      labels: ["backend"], reviewRequests: [{ login: null, teamSlug: "wearenewpublic/platform" }] }),
    pr({ repo: "Broomy-AI/broomy", number: 108, title: "Deduplicate code", headRefName: "dedupe",
      reviewRequests: [{ login: "robennals", teamSlug: null }] }),
  ];
  const numbers = (query: string) => searchPullRequests(prs, query).map((match) => match.number);

  it("returns everything for a blank query", () => {
    expect(searchPullRequests(prs, "   ")).toHaveLength(3);
  });
  it("matches title, repository, number, branch, author, label and who was asked, case-insensitively", () => {
    expect(numbers("VOTING")).toEqual([5622]);
    expect(numbers("broomy")).toEqual([108]);
    expect(numbers("#5898")).toEqual([5898]);
    expect(numbers("orpc-trans")).toEqual([5898]);
    expect(numbers("tilgovi")).toEqual([5622]);
    expect(numbers("backend")).toEqual([5622]);
    expect(numbers("platform")).toEqual([5622]);
    expect(numbers("robennals")).toEqual([108]);
  });
  it("narrows as terms are added, rather than widening", () => {
    expect(numbers("psi")).toEqual([5898, 5622]);
    expect(numbers("psi vote")).toEqual([5622]);
    expect(numbers("psi vote nonsense")).toEqual([]);
  });
});
