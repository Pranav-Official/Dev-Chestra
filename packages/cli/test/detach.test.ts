import type { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { detachStart } from "../src/detach.js";
import type { ServerStatus } from "../src/server-control.js";
import { bootstrapUrl, type ServerMetadata, writeServerMetadata } from "../src/server-metadata.js";

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "devchestra-detach-"));
  dirs.push(dir);
  const metadata: ServerMetadata = {
    version: "0.1.0",
    pid: process.pid,
    pidStart: "test-process",
    port: 4821,
    token: "a".repeat(43),
    instanceId: "test-instance",
    startedAt: Date.now(),
  };
  await writeServerMetadata(dir, metadata);
  const status: ServerStatus = {
    state: "running",
    dataDir: dir,
    pid: metadata.pid,
    port: metadata.port,
    startedAt: metadata.startedAt,
    url: "http://127.0.0.1:4821/",
  };
  let output = "";
  const stdout = new Writable({
    write(chunk, _encoding, done) {
      output += chunk.toString();
      done();
    },
  });
  return { dir, metadata, status, stdout, output: () => output };
}

describe("background start launch URL", () => {
  it.each([false, true])("prints the existing token only on request (json=%s)", async (json) => {
    const f = await fixture();
    const spawnImpl = vi.fn();
    const deps = {
      statusImpl: async () => f.status,
      spawnImpl: spawnImpl as typeof spawn,
      stdout: f.stdout,
    };
    expect(await detachStart(f.dir, { json }, deps)).toBe(0);
    expect(f.output()).not.toContain(f.metadata.token);
    expect(await detachStart(f.dir, { json, printUrl: true }, deps)).toBe(0);
    expect(f.output()).toContain(`devchestra: ${bootstrapUrl(f.metadata)}\n`);
    expect(spawnImpl).not.toHaveBeenCalled();
  });

  it("prints a new server token in the parent without passing the flag to the logged child", async () => {
    const f = await fixture();
    vi.spyOn(process, "argv", "get").mockReturnValue([
      process.execPath,
      "devchestra.js",
      "start",
      "--no-open",
      "--print-url",
    ]);
    const statusImpl = vi
      .fn()
      .mockResolvedValueOnce({ state: "stopped" })
      .mockResolvedValue(f.status);
    const spawnImpl = vi.fn(() => ({ on: vi.fn(), unref: vi.fn() }));
    expect(
      await detachStart(
        f.dir,
        { printUrl: true },
        {
          statusImpl,
          spawnImpl: spawnImpl as unknown as typeof spawn,
          stdout: f.stdout,
        },
      ),
    ).toBe(0);
    expect(f.output()).toContain(bootstrapUrl(f.metadata));
    expect(spawnImpl).toHaveBeenCalledWith(
      process.execPath,
      ["devchestra.js", "start", "--no-open", "--foreground"],
      expect.objectContaining({ detached: true }),
    );
  });

  it("refuses to print a token if metadata changed after the status check", async () => {
    const f = await fixture();
    expect(
      await detachStart(
        f.dir,
        { printUrl: true },
        {
          statusImpl: async () => ({ ...f.status, startedAt: f.metadata.startedAt - 1 }),
          stdout: f.stdout,
          stderr: f.stdout,
        },
      ),
    ).toBe(1);
    expect(f.output()).toContain("could not read launch URL");
    expect(f.output()).not.toContain(f.metadata.token);
  });
});
