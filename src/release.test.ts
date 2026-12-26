import { expect, test } from "bun:test";
import { join } from "node:path";

// The package's declaration (space.release.yaml, spec 2) and the git deployment's (space.yaml,
// spec 1) describe the same app until the deployment moves to the package: they must not drift.

const root = join(import.meta.dir, "..");
const read = async (file: string) => Bun.YAML.parse(await Bun.file(join(root, file)).text()) as Record<string, unknown>;

test("space.release.yaml carries space.yaml's components", async () => {
  const source = await read("space.yaml");
  const release = await read("space.release.yaml");
  const { spec: _s, service: _sv, url: _u, deploy: _d, storage: sourceStorage, tasks: sourceTasks, ...components } = source;
  const { spec, version, requires, offline, launch, build, storage, tasks, counterparts, ...releaseComponents } = release;
  expect(releaseComponents).toEqual(components);
  // Counterparts are a package's only (spec 2): ai-todo on another machine reaches this one's /api/remote with a service token.
  expect(source.counterparts).toBeUndefined();
  expect(counterparts).toEqual({ protocol: 1, paths: ["/api/remote"] });
  // A package's HTTP task names a path on the app's own service; the git deployment's names the loopback port.
  const local = (t: { run: { http?: { url: string } } }) => (t.run.http ? { ...t, run: { ...t.run, http: { ...t.run.http, url: t.run.http.url.replace(/^http:\/\/127\.0\.0\.1:\$\{PORT\}/, "") } } } : t);
  expect(tasks).toEqual((sourceTasks as Parameters<typeof local>[0][]).map(local));
  expect((tasks as { run: { http?: { url: string } } }[]).every((t) => !t.run.http || t.run.http.url.startsWith("/"))).toBe(true);
  // The one difference: a package installs on a Space without a bucket too, where pictures go to files.
  const { blobs: sourceBlobs, ...sourceRest } = sourceStorage as Record<string, unknown>;
  const { blobs, ...rest } = storage as Record<string, unknown>;
  expect(rest).toEqual(sourceRest);
  expect(sourceBlobs).toBe("s3");
  expect(blobs).toEqual({ backend: "s3", fallback: "file" });
  expect(spec).toBe(2);
  expect(version).toBe((await Bun.file(join(root, "package.json")).json()).version);
  expect(requires).toMatchObject({ spaceApi: 1 });
  expect(offline).toBeDefined();
  expect(launch).toMatchObject({ kind: "process", entry: "dist/index.js", health: (source.service as { health: string }).health });
  expect(build).toMatchObject({ run: "bun run build" });
  // The planner agent runs `bun src/cli.ts` (which prints its chat cards with src/cards.ts): the package must carry both.
  expect((build as { include: string[] }).include).toEqual(expect.arrayContaining(["dist", "src/cli.ts", "src/cards.ts", "agents", "skills", "icon.png"]));
  // And every module those load at run time (a type-only import is erased).
  const needed = new Set<string>();
  const walk = async (file: string) => {
    if (needed.has(file)) return;
    needed.add(file);
    const text = await Bun.file(join(root, file)).text();
    for (const m of text.matchAll(/^import (?!type )[^;]*?from "\.\/([^"]+)";/gm)) await walk(`src/${m[1]}`);
  };
  await walk("src/cli.ts");
  expect((build as { include: string[] }).include).toEqual(expect.arrayContaining([...needed]));
});

// A Space before ai-space PR 190 validates a package by writing its components out with Bun.YAML.stringify
// and reading them back; Bun 1.3.0 cannot read " ... " in a quoted string, so such a package fails to install there.
test("space.release.yaml survives Bun's YAML round trip", async () => {
  const release = await read("space.release.yaml");
  expect(Bun.YAML.parse(Bun.YAML.stringify(release))).toEqual(release);
});

// The one way to the AI is ai-space's New conversation, with the first agent the app declares: no chat of the app's own.
test("the app declares the planner and no assistant on its page", async () => {
  for (const file of ["space.yaml", "space.release.yaml"]) {
    const m = (await read(file)) as { assistant?: unknown; i18n: { zh: Record<string, unknown> }; agents: { name: string; tools: string[] }[] };
    expect(m.assistant).toBeUndefined();
    expect(m.i18n.zh.assistant).toBeUndefined();
    expect(m.agents.map((a) => a.name)).toEqual(["planner"]);
    expect(m.agents[0]!.tools).toContain("Bash(bun src/cli.ts *)");
  }
  const page = await Bun.file(join(root, "web/index.html")).text() + await Bun.file(join(root, "web/app.ts")).text();
  expect(page).not.toContain("/_space/assistant");
});
