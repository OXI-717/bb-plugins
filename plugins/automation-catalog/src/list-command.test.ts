import { afterEach, describe, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "../server";

const hosts: ReturnType<typeof createFakePluginHost>[] = [];
afterEach(async () => { for (const host of hosts.splice(0)) await host.harness.lifecycle.dispose(); });

/** Sources with the given number of entries each; every third entry belongs to a project. */
async function setup(sources: Record<string, number>) {
  const host = createFakePluginHost({ pluginId: "automation-catalog" });
  hosts.push(host);
  plugin(host.bb);
  for (const [id, count] of Object.entries(sources)) {
    await host.harness.behavior.callRpc("catalog_publish", {
      source: { id, name: `Example ${id}`, staleAfterMs: 60000 }, observedAt: 1, error: null, runs: [],
      tasks: Array.from({ length: count }, (_, index) => ({
        id: `task-${index}`, name: `Task ${index}`, host: "example-server", scope: "personal", owner: null, team: null,
        projectId: index % 3 ? null : "proj_example", scheduler: "cron", executor: "script", schedule: null, state: "active",
        description: "", history: "available", url: null,
      })),
    });
  }
  const all = await host.harness.behavior.callRpc("catalog_list", undefined) as { tasks: { key: string; sourceId: string; projectId: string | null }[]; sources: unknown[] };
  const cli = (...argv: string[]) => host.harness.behavior.runCli(argv);
  const run = (...argv: string[]) => cli("list", ...argv, "--json");
  async function list(...argv: string[]) {
    const { exitCode, stdout, stderr } = await run(...argv);
    expect(exitCode).toBe(0);
    return { ...JSON.parse(stdout!) as { tasks: typeof all.tasks; sources: unknown[]; total: number; truncated: boolean }, stderr: stderr ?? "" };
  }
  return { all, cli, run, list };
}

describe("the list command", () => {
  it("says that a shortened list is incomplete, in the answer and on stderr", async () => {
    const { all, list } = await setup({ first: 101 });
    const { stderr, ...answer } = await list();
    expect(answer).toEqual({ tasks: all.tasks.slice(0, 100), sources: all.sources, total: 101, truncated: true });
    expect(stderr).toBe("The list is incomplete: 100 of 101 entries are shown. For all entries run: bb plugin rpc call automation-catalog catalog_list --json");
  });
  it("is quiet when every entry is shown", async () => {
    const { all, list } = await setup({ first: 100 });
    expect(await list()).toEqual({ tasks: all.tasks, sources: all.sources, total: 100, truncated: false, stderr: "" });
  });
  it("counts the total after the filters", async () => {
    const { all, list } = await setup({ first: 110, second: 9 });
    const second = all.tasks.filter(task => task.sourceId === "second");
    expect(await list("--source", "second")).toMatchObject({ tasks: second, total: 9, truncated: false });
    expect(await list("--project", "proj_example")).toMatchObject({ total: 40, truncated: false });
    expect(await list("--project", "proj_example", "--source", "second")).toMatchObject({ tasks: second.filter(task => task.projectId), total: 3 });
    expect(await list("--source", "first")).toMatchObject({ total: 110, truncated: true });
    expect(await list("--project", "proj_other")).toMatchObject({ tasks: [], total: 0, truncated: false });
  });
  it("pages to the end without gaps or repeats", async () => {
    const { all, list } = await setup({ first: 205 });
    const pages = [await list("--offset", "0"), await list("--offset", "100"), await list("--offset", "200")];
    expect(pages.map(page => page.truncated)).toEqual([true, true, false]);
    expect(pages.flatMap(page => page.tasks)).toEqual(all.tasks);
    expect(await list("--offset", "105")).toMatchObject({ truncated: false });
    expect(await list("--offset", "205")).toMatchObject({ tasks: [], total: 205, truncated: false });
  });
  it("pages inside a filter", async () => {
    const { all, list } = await setup({ first: 110, second: 120 });
    const second = all.tasks.filter(task => task.sourceId === "second");
    expect(await list("--source", "second", "--offset", "15")).toMatchObject({ tasks: second.slice(15, 115), total: 120, truncated: true });
    expect(await list("--offset", "100", "--source", "second")).toMatchObject({ tasks: second.slice(100), total: 120, truncated: false });
    expect(await list("--project", "proj_example", "--source", "second", "--offset", "38"))
      .toMatchObject({ tasks: second.filter(task => task.projectId).slice(38), total: 40, truncated: false });
  });
  it("answers with an empty complete page when the offset is past the end", async () => {
    const { list } = await setup({ first: 3 });
    for (const offset of ["4", "999999999"])
      expect(await list("--offset", offset)).toMatchObject({ tasks: [], total: 3, truncated: false, stderr: "" });
  });
  it("answers the same without --json and with it in another place", async () => {
    const { cli } = await setup({ first: 5 });
    const expected = await cli("list", "--source", "first", "--offset", "2", "--json");
    expect(expected.exitCode).toBe(0);
    expect(JSON.parse(expected.stdout!).tasks).toHaveLength(3);
    for (const argv of [
      ["list", "--source", "first", "--offset", "2"],
      ["list", "--json", "--source", "first", "--offset", "2"],
      ["list", "--source", "first", "--json", "--offset", "2"],
      ["--json", "list", "--source", "first", "--offset", "2"],
    ]) expect(await cli(...argv)).toEqual(expected);
  });
  it.each([
    [["--projct", "proj_example"], "Unknown option: --projct"],
    [["extra"], "Unknown option: extra"],
    [["--project"], "--project needs a value"],
    [["--source", "--offset", "1"], "--source needs a value"],
    [["--offset", "1", "--offset", "2"], "--offset is given twice"],
    [["--offset", "-1"], "--offset needs a whole number, 0 or more"],
    [["--offset", "1.5"], "--offset needs a whole number, 0 or more"],
    [["--source", "absent"], "Unknown source: absent"],
  ])("refuses %j", async (argv, message) => {
    const { run } = await setup({ first: 1 });
    const { exitCode, stdout, stderr } = await run(...argv);
    expect({ exitCode, stdout: stdout ?? "" }).toEqual({ exitCode: 1, stdout: "" });
    expect(stderr).toBe(`${message}\nUsage: bb automation-catalog list [--project ID] [--source ID] [--offset N] [--json]`);
  });
});
