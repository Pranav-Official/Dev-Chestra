import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const main = resolve(import.meta.dirname, "../dist/main.js");
const dirs: string[] = [];
const servers: ChildProcess[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.kill("SIGKILL");
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function shellWorkflow(id: string): Record<string, unknown> {
  return {
    schemaVersion: 1,
    id,
    name: id,
    graph: {
      nodes: [
        { id: "start", type: "start", name: "Start", params: [] },
        {
          id: "s1",
          type: "shell",
          name: "Diag",
          command: 'bash "$DEVCHESTRA_WORKFLOW_DIR/scripts/diag.sh"',
          timeoutMin: 5,
        },
        { id: "end", type: "end", name: "End", status: "success", result: "{}" },
      ],
      edges: [
        { id: "e1", from: "start", to: "s1" },
        { id: "e2", from: "s1", to: "end" },
      ],
    },
  };
}

function pollWorkflow(): Record<string, unknown> {
  return {
    schemaVersion: 1,
    id: "poll",
    name: "Poll",
    graph: {
      nodes: [
        {
          id: "start",
          type: "start",
          name: "Start",
          params: [{ name: "item", type: "string", required: true }],
          polling: {
            enabled: true,
            dedupe: false,
            workspace: "project",
            probe: {
              id: "probe",
              type: "shell",
              name: "Poll probe",
              command: 'echo \'{"item":"x"}\'',
              timeoutMin: 5,
            },
          },
        },
        { id: "end", type: "end", name: "End", status: "success", result: "{}" },
      ],
      edges: [{ id: "e1", from: "start", to: "end" }],
    },
  };
}

function webhookWorkflow(): Record<string, unknown> {
  return {
    schemaVersion: 1,
    id: "hook",
    name: "Hook",
    graph: {
      nodes: [
        {
          id: "start",
          type: "start",
          name: "Start",
          params: [{ name: "title", type: "string", required: true }],
          webhook: { enabled: true, paramMapping: { title: "body.issue.title" } },
        },
        { id: "end", type: "end", name: "End", status: "success", result: "{}" },
      ],
      edges: [{ id: "e1", from: "start", to: "end" }],
    },
  };
}

describe.skipIf(!existsSync(main))("external workflow source CLI parity e2e", () => {
  it("exposes source-aware workflow, archive, run and trigger commands as JSON", async () => {
    const root = mkdtempSync(join(tmpdir(), "devchestra-source-cli-e2e-"));
    dirs.push(root);
    const project = join(root, "project");
    const source = join(root, "source");
    const data = join(root, "data");
    mkdirSync(project);
    execFileSync("git", ["init", "-q"], { cwd: project });
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: project });
    execFileSync("git", ["config", "user.name", "T"], { cwd: project });
    write(join(project, "README.md"), "product\n");
    execFileSync("git", ["add", "README.md"], { cwd: project });
    execFileSync("git", ["commit", "-qm", "init"], { cwd: project });

    write(
      join(source, "devchestra-source.json"),
      JSON.stringify({
        version: 1,
        workflowsDir: "workflows",
        bundlePaths: ["workflows", "scripts"],
      }),
    );
    write(join(source, "workflows", "quick.json"), JSON.stringify(shellWorkflow("quick")));
    write(join(source, "workflows", "poll.json"), JSON.stringify(pollWorkflow()));
    write(join(source, "workflows", "hook.json"), JSON.stringify(webhookWorkflow()));
    write(join(source, "scripts", "diag.sh"), "#!/usr/bin/env bash\necho source-quick-ok\n");

    const server = spawn(
      process.execPath,
      [main, "start", "--headless", "--foreground", "--data-dir", data, "--port", "0"],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    servers.push(server);
    await new Promise<void>((done, fail) => {
      const timer = setTimeout(() => fail(new Error("server did not start")), 20_000);
      server.stdout?.on("data", (chunk: Buffer) => {
        if (chunk.toString().includes("devchestra.ready")) {
          clearTimeout(timer);
          done();
        }
      });
      server.once("exit", () => {
        clearTimeout(timer);
        fail(new Error("server exited"));
      });
    });
    const run = (...args: string[]) => {
      const result = spawnSync(process.execPath, [main, ...args, "--data-dir", data], {
        encoding: "utf8",
        timeout: 20_000,
      });
      return { code: result.status, out: result.stdout, err: result.stderr };
    };

    const added = run("project", "add", project, "--no-starters");
    expect(added.code, added.err).toBe(0);
    expect(existsSync(join(project, ".devchestra", "workflows"))).toBe(false);
    const registered = run("workflow-source", "register", source, "--name", "team", "--json");
    expect(registered.code, registered.err).toBe(0);
    expect(JSON.parse(registered.out)).toMatchObject({
      type: "summary",
      source: { name: "team" },
      health: "ok",
    });
    const attached = run(
      "project",
      "workflow-source",
      "attach",
      "team",
      "--project",
      project,
      "--alias",
      "automation",
      "--json",
    );
    expect(attached.code, attached.err).toBe(0);
    const binding = JSON.parse(attached.out).binding as { id: string; alias: string };

    const listed = run("workflow", "list", "--project", project, "--source", "automation");
    expect(listed.code, listed.err).toBe(0);
    const listBody = JSON.parse(listed.out) as {
      contractVersion: number;
      items: { id: string; sourceBindingId: string; sourceAlias: string }[];
    };
    expect(listBody.contractVersion).toBe(1);
    expect(listBody.items.map((item) => item.id).sort()).toEqual(["hook", "poll", "quick"]);
    expect(listBody.items.every((item) => item.sourceBindingId === binding.id)).toBe(true);
    expect(listBody.items.every((item) => item.sourceAlias === "automation")).toBe(true);

    const shown = run("workflow", "show", "automation:quick", "--project", project);
    expect(shown.code, shown.err).toBe(0);
    const shownBody = JSON.parse(shown.out);
    expect(shownBody).toMatchObject({
      sourceBindingId: binding.id,
      sourceAlias: "automation",
      editMode: "editable",
      workflow: { id: "quick" },
    });
    expect(typeof shownBody.etag).toBe("string");

    const newWorkflow = join(root, "created.json");
    writeFileSync(newWorkflow, JSON.stringify(shellWorkflow("created")));
    const validated = run(
      "workflow",
      "validate",
      "--project",
      project,
      "--source",
      "automation",
      "--file",
      newWorkflow,
    );
    expect(validated.code, validated.err).toBe(0);
    const created = run(
      "workflow",
      "create",
      "--project",
      project,
      "--source",
      "automation",
      "--file",
      newWorkflow,
    );
    expect(created.code, created.err).toBe(0);
    const createdBody = JSON.parse(created.out);
    expect(createdBody).toMatchObject({ sourceBindingId: binding.id, sourceAlias: "automation" });
    expect(existsSync(join(source, "workflows", "created.json"))).toBe(true);
    const edited = shellWorkflow("created");
    edited.name = "Created updated";
    writeFileSync(newWorkflow, JSON.stringify(edited));
    const saved = run(
      "workflow",
      "save",
      "automation:created",
      "--project",
      project,
      "--file",
      newWorkflow,
      "--if-match",
      createdBody.etag,
    );
    expect(saved.code, saved.err).toBe(0);
    const savedBody = JSON.parse(saved.out);
    expect(savedBody.workflow.name).toBe("Created updated");
    const getAlias = run("workflow", "get", "automation:created", "--project", project);
    expect(getAlias.code, getAlias.err).toBe(0);
    expect(JSON.parse(getAlias.out).workflow.name).toBe("Created updated");
    const deleted = run(
      "workflow",
      "delete",
      "automation:created",
      "--project",
      project,
      "--if-match",
      savedBody.etag,
    );
    expect(deleted.code, deleted.err).toBe(0);
    expect(JSON.parse(deleted.out)).toMatchObject({ ok: true });

    const started = run(
      "run",
      "start",
      "automation:quick",
      "--project",
      project,
      "--idempotency-key",
      "source-e2e",
    );
    expect(started.code, started.err).toBe(0);
    const runId = (JSON.parse(started.out) as { runId: string }).runId;
    const watcher = run("run", "watch", runId, "--timeout", "15");
    expect(watcher.code, watcher.err).toBe(0);
    const history = run(
      "run",
      "list",
      "--project",
      project,
      "--source",
      "automation",
      "--workflow",
      "quick",
    );
    expect(history.code, history.err).toBe(0);
    const historyItem = (JSON.parse(history.out).items as Record<string, unknown>[]).find(
      (item) => item.id === runId,
    );
    expect(historyItem).toMatchObject({
      sourceBindingId: binding.id,
      sourceAlias: "automation",
      workflowRelativePath: "workflows/quick.json",
    });
    const archived = run("workflow", "archive-runs", "automation:quick", "--project", project);
    expect(archived.code, archived.err).toBe(0);
    expect(JSON.parse(archived.out)).toMatchObject({
      contractVersion: 1,
      ok: true,
      workflowId: "quick",
      sourceBindingId: binding.id,
    });

    const probe = run("poll", "probe", "automation:poll", "--project", project);
    expect(probe.code, probe.err).toBe(0);
    expect(JSON.parse(probe.out)).toMatchObject({ outcome: "found", params: { item: "x" } });
    const pollStatus = run("poll", "status", "automation:poll", "--project", project);
    expect(pollStatus.code, pollStatus.err).toBe(0);
    expect(JSON.parse(pollStatus.out)).toMatchObject({ supported: true, armed: false });
    const armedPoll = run(
      "poll",
      "arm",
      "automation:poll",
      "--project",
      project,
      "--interval",
      "10",
    );
    expect(armedPoll.code, armedPoll.err).toBe(0);
    expect(JSON.parse(armedPoll.out)).toMatchObject({
      supported: true,
      armed: true,
      intervalSeconds: 10,
    });
    const refreshedPoll = run("poll", "refresh", "automation:poll", "--project", project);
    expect(refreshedPoll.code, refreshedPoll.err).toBe(0);
    expect(JSON.parse(refreshedPoll.out)).toMatchObject({ armed: true });
    const disarmedPoll = run("poll", "disarm", "automation:poll", "--project", project);
    expect(disarmedPoll.code, disarmedPoll.err).toBe(0);
    expect(JSON.parse(disarmedPoll.out)).toMatchObject({ armed: false });

    const armedWebhook = run("webhook", "arm", "automation:hook", "--project", project);
    expect(armedWebhook.code, armedWebhook.err).toBe(0);
    const armedWebhookBody = JSON.parse(armedWebhook.out);
    expect(armedWebhookBody).toMatchObject({ status: { supported: true, armed: true } });
    expect(typeof armedWebhookBody.secret).toBe("string");
    const webhookStatus = run("webhook", "status", "automation:hook", "--project", project);
    expect(webhookStatus.code, webhookStatus.err).toBe(0);
    expect(JSON.parse(webhookStatus.out)).toMatchObject({ supported: true, armed: true });
    const rotated = run("webhook", "rotate", "automation:hook", "--project", project);
    expect(rotated.code, rotated.err).toBe(0);
    expect(JSON.parse(rotated.out).secret).not.toBe(armedWebhookBody.secret);
    const refreshedWebhook = run("webhook", "refresh", "automation:hook", "--project", project);
    expect(refreshedWebhook.code, refreshedWebhook.err).toBe(0);
    expect(JSON.parse(refreshedWebhook.out)).toMatchObject({ supported: true, armed: true });
    const armedList = run("trigger", "list");
    expect(armedList.code, armedList.err).toBe(0);
    expect(JSON.parse(armedList.out)).toMatchObject({
      contractVersion: 1,
      webhooks: [
        expect.objectContaining({
          projectId: expect.any(String),
          sourceBindingId: binding.id,
          workflowId: "hook",
        }),
      ],
    });
    const disarmedWebhook = run("webhook", "disarm", "automation:hook", "--project", project);
    expect(disarmedWebhook.code, disarmedWebhook.err).toBe(0);
    expect(JSON.parse(disarmedWebhook.out)).toMatchObject({ armed: false });

    // Offline CLI detach must disarm armed triggers and release their retained bundles.
    const rearmedPoll = run(
      "poll",
      "arm",
      "automation:poll",
      "--project",
      project,
      "--interval",
      "10",
    );
    expect(rearmedPoll.code, rearmedPoll.err).toBe(0);
    const detached = run(
      "project",
      "workflow-source",
      "detach",
      "automation",
      "--project",
      project,
      "--json",
    );
    expect(detached.code, detached.err).toBe(0);
    expect(JSON.parse(detached.out)).toMatchObject({
      type: "summary",
      binding: { alias: "automation", detachedAt: expect.any(Number) },
    });
    const afterDetach = run("trigger", "list");
    expect(afterDetach.code, afterDetach.err).toBe(0);
    expect(JSON.parse(afterDetach.out)).toMatchObject({ polling: [], webhooks: [] });
    const detachedSource = run("workflow", "list", "--project", project, "--source", "automation");
    expect(detachedSource.code).toBe(4);
    expect(run("stop", "--force").code).toBe(0);
  }, 60_000);
});
