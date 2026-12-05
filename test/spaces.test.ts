import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// state.ts reads the state dir when it loads, so set it first.
process.env.XDG_STATE_HOME = mkdtempSync(join(tmpdir(), "open-eyes-spaces-"));
delete process.env.OPEN_EYES_PORT;
const { forgetSpace, loadState, saveState, space, spaceDir, spaces, stateDir } = await import("../src/state.ts");

const TARGET = (n: number) => String(n).repeat(32);
const inSpace = <T>(name: string, run: () => T): T => {
  process.env.OPEN_EYES_SPACE = name;
  try {
    return run();
  } finally {
    delete process.env.OPEN_EYES_SPACE;
  }
};

test("the default space finds its window in a state file from before 0.7.0", () => {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, "state.json"), JSON.stringify({ port: 9333, targetId: TARGET(1), refs: {} }));
  const state = loadState();
  assert.equal(state.targetId, TARGET(1));
  assert.equal(state.port, 9333);
});

test("spaces keep their own windows and never undo each other's shared changes", () => {
  writeFileSync(join(stateDir, "state.json"), JSON.stringify({ port: 9333, daemonPid: 42 }));
  const main = loadState();
  const other = inSpace("a", () => loadState());
  // Space a sees the daemon is gone while the default space is still working.
  inSpace("a", () => saveState({ ...other, daemonPid: undefined, targetId: TARGET(2) }));
  saveState({ ...main, targetId: TARGET(3) });

  assert.equal(loadState().daemonPid, undefined);
  assert.equal(loadState().port, 9333, "a field written before 0.7.0 is still read");
  assert.equal(loadState().targetId, TARGET(3));
  assert.equal(inSpace("a", () => loadState()).targetId, TARGET(2));
});

test("a command reads the whole state while another one writes it", async () => {
  saveState({ ...loadState(), targetId: TARGET(4) });
  const url = new URL("../src/state.ts", import.meta.url).href;
  const script = `const { loadState, saveState } = await import(${JSON.stringify(url)}); console.log("started"); for (let i = 0; i < 1000; i++) saveState({ ...loadState(), nextRef: i + 1 });`;
  const writer = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
  const exit = once(writer, "exit");
  await once(writer.stdout, "data");
  while (writer.exitCode === null) {
    for (let i = 0; i < 50; i++) assert.equal(loadState().targetId, TARGET(4));
    await new Promise(setImmediate);
  }
  assert.deepEqual(await exit, [0, null]);
});

test("commands in two spaces saving the shared state at once keep both changes", async () => {
  const url = new URL("../src/state.ts", import.meta.url).href;
  const loop = (space: string, field: string) =>
    spawn(process.execPath, ["--input-type=module", "-e", `const { loadState, saveState } = await import(${JSON.stringify(url)}); for (let i = 1; i <= 300; i++) saveState({ ...loadState(), ${field} });`], {
      env: { ...process.env, OPEN_EYES_SPACE: space },
      stdio: "inherit",
    });
  for (let round = 0; round < 10; round++) {
    const writers = [loop("a", "daemonPid: 1000 + i"), loop("b", `showTokens: i % 2 === ${round % 2} || undefined`), loop("c", `port: 2000 + i + ${round}`)];
    assert.deepEqual(await Promise.all(writers.map((writer) => once(writer, "exit"))), [[0, null], [0, null], [0, null]]);
    const { daemonPid, showTokens, port } = loadState();
    assert.deepEqual({ daemonPid, showTokens, port }, { daemonPid: 1300, showTokens: round % 2 === 0 || undefined, port: 2300 + round }, `round ${round}`);
  }
});

test("a space name means the same space in any case", () => {
  assert.equal(inSpace("Work", () => space()), "work");
  assert.equal(inSpace("WORK", () => spaceDir()), inSpace("work", () => spaceDir()));
});

test("a closed space is forgotten while its watcher deletes its own files", async () => {
  for (let round = 0; round < 5; round++) {
    const dir = spaceDir("gone");
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 3000; i++) writeFileSync(join(dir, `f${i}`), "");
    const deleteAll = `console.log("started"); for (let i = 2999; i >= 0; i--) fs.rmSync(${JSON.stringify(dir)} + "/f" + i, { force: true })`;
    const watcher = spawn(process.execPath, ["-e", deleteAll]);
    await once(watcher.stdout, "data");
    forgetSpace("gone");
    await new Promise((resolve) => watcher.on("exit", resolve));
    assert.ok(!spaces().includes("gone"), `round ${round}`);
  }
});
