import { describe, expect, it } from "vitest";
import {
  API_MAJOR_HEADER,
  ApiClient,
  ApiProtocolError,
  type RunChangesResponse,
  runChangesResponseSchema,
} from "../src/index.js";

function sampleResponse(): RunChangesResponse {
  return {
    available: true,
    workspacePath: "/tmp/example-repo",
    branch: "feat/fix-tests",
    baseCommit: "a".repeat(40),
    headCommit: "b".repeat(40),
    stats: {
      filesChanged: 4,
      insertions: 12,
      deletions: 3,
      truncatedFiles: 0,
    },
    files: [
      {
        path: "src/calc.ts",
        status: "modified",
        insertions: 2,
        deletions: 1,
        binary: false,
        truncated: false,
        hunks: [
          {
            header: "@@ -1,3 +1,4 @@ export function add(a: number, b: number) {",
            oldStart: 1,
            oldLines: 3,
            newStart: 1,
            newLines: 4,
            lines: [
              {
                kind: "context",
                oldLine: 1,
                newLine: 1,
                text: "export function add(a: number, b: number) {",
              },
              { kind: "del", oldLine: 2, newLine: null, text: "  return a - b;" },
              { kind: "add", oldLine: null, newLine: 2, text: "  return a + b;" },
              { kind: "add", oldLine: null, newLine: 3, text: "// fixed" },
              { kind: "meta", oldLine: null, newLine: null, text: "\\ No newline at end of file" },
            ],
          },
        ],
      },
      {
        path: "src/new-name.ts",
        oldPath: "src/old-name.ts",
        status: "renamed",
        insertions: 0,
        deletions: 0,
        binary: false,
        truncated: false,
        hunks: [],
      },
      {
        path: "test/calc.test.ts",
        status: "untracked",
        insertions: 10,
        deletions: 0,
        binary: false,
        truncated: false,
        hunks: [
          {
            header: "@@ -0,0 +1,1 @@",
            oldStart: 0,
            oldLines: 0,
            newStart: 1,
            newLines: 1,
            lines: [{ kind: "add", oldLine: null, newLine: 1, text: "test('adds', () => {});" }],
          },
        ],
      },
      {
        path: "assets/logo.png",
        status: "deleted",
        insertions: 0,
        deletions: 2,
        binary: true,
        truncated: false,
        hunks: [],
      },
    ],
  };
}

describe("RunChangesResponse schema & client", () => {
  it("accepts a complete available workspace diff response", () => {
    const payload = sampleResponse();
    expect(runChangesResponseSchema.parse(payload)).toEqual(payload);
  });

  it("accepts an unavailable response with reason", () => {
    const payload: RunChangesResponse = {
      available: false,
      reason: "Workspace is not a Git repository.",
      branch: null,
      baseCommit: null,
      headCommit: null,
      stats: { filesChanged: 0, insertions: 0, deletions: 0, truncatedFiles: 0 },
      files: [],
    };
    expect(runChangesResponseSchema.parse(payload)).toEqual(payload);
  });

  it("rejects malformed payloads and unknown keys", () => {
    const base = sampleResponse();
    expect(() => runChangesResponseSchema.parse({ ...base, extra: true })).toThrow();
    expect(() =>
      runChangesResponseSchema.parse({
        ...base,
        stats: { ...base.stats, insertions: -1 },
      }),
    ).toThrow();
    expect(() =>
      runChangesResponseSchema.parse({
        ...base,
        files: [{ ...base.files[0], status: "copied" }],
      }),
    ).toThrow();
    expect(() =>
      runChangesResponseSchema.parse({
        ...base,
        files: [
          {
            ...base.files[0],
            hunks: [
              {
                ...base.files[0]?.hunks[0],
                lines: [{ kind: "add", oldLine: 0, newLine: 1, text: "bad oldLine" }],
              },
            ],
          },
        ],
      }),
    ).toThrow();
  });

  it("fetches and validates run changes through ApiClient.getRunChanges", async () => {
    const expected = sampleResponse();
    let seenUrl = "";
    let seenMethod = "";
    const client = new ApiClient({
      baseUrl: "http://127.0.0.1:4312",
      fetch: async (input, init) => {
        seenUrl = String(input);
        seenMethod = init?.method ?? "GET";
        return new Response(JSON.stringify(expected), {
          status: 200,
          headers: {
            "content-type": "application/json",
            [API_MAJOR_HEADER]: "1",
          },
        });
      },
    });

    const result = await client.getRunChanges("01ARZ3NDEKTSV4RRFFQ69G5FAV");
    expect(seenMethod).toBe("GET");
    expect(seenUrl).toBe("http://127.0.0.1:4312/api/runs/01ARZ3NDEKTSV4RRFFQ69G5FAV/changes");
    expect(result).toEqual(expected);
  });

  it("throws ApiProtocolError when the server returns an invalid changes payload", async () => {
    const client = new ApiClient({
      baseUrl: "http://127.0.0.1:4312",
      fetch: async () =>
        new Response(JSON.stringify({ available: true }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            [API_MAJOR_HEADER]: "1",
          },
        }),
    });

    await expect(client.getRunChanges("01ARZ3NDEKTSV4RRFFQ69G5FAV")).rejects.toBeInstanceOf(
      ApiProtocolError,
    );
  });
});
