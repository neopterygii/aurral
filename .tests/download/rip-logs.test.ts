import { test, afterAll } from "vite-plus/test";
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setupIsolatedBackend, cleanupIsolatedState } from "../helpers/backendTestHarness.ts";

const [state, { keepRipLogs, removeEmptiedFolder }] = await setupIsolatedBackend(
  "rip-logs",
  () => import("../../backend/services/libraryFiles/fileTransfer.ts"),
);

afterAll(async () => {
  await cleanupIsolatedState(state);
});

async function put(file: string, text = "data") {
  await mkdir(join(file, ".."), { recursive: true });
  await writeFile(file, text);
  return file;
}

test("each disc's rip log lands beside the album with its disc in the name, and a log for the whole album keeps its name", async () => {
  const download = join(state.baseDir, "two-disc-download");
  const album = join(state.baseDir, "two-disc-library", "The Band", "Disc Album");
  await mkdir(album, { recursive: true });
  const first = await put(join(download, "CD1", "01 Bomb.flac"));
  const second = await put(join(download, "CD2", "01 Bomb.flac"));
  await put(join(download, "CD1", "Disc Album.log"), "EAC disc 1");
  await put(join(download, "CD1", "Disc Album.cue"));
  await put(join(download, "CD2", "Disc Album.log"), "EAC disc 2");
  await put(join(download, "Disc Album.log"), "whole album");
  await put(join(download, "Scans", "scanner.log"));

  const kept = await keepRipLogs(download, [
    { from: first, to: join(album, "01 - Bomb.flac"), disc: 1 },
    { from: second, to: join(album, "2-01 - Bomb.flac"), disc: 2 },
  ]);

  assert.equal(kept.length, 4);
  assert.deepEqual((await readdir(album)).sort(), [
    "Disc Album (Disc 1).cue",
    "Disc Album (Disc 1).log",
    "Disc Album (Disc 2).log",
    "Disc Album.log",
  ]);
  assert.equal(await readFile(join(album, "Disc Album (Disc 2).log"), "utf8"), "EAC disc 2");
});

test("a single-disc album keeps its rip log's name and never replaces a log already there", async () => {
  const download = join(state.baseDir, "one-disc-download");
  const album = join(state.baseDir, "one-disc-library", "The Band", "Album");
  const track = await put(join(download, "01 First.flac"));
  await put(join(download, "Album.log"), "new rip");
  await put(join(album, "Album.log"), "kept rip");

  assert.deepEqual(
    await keepRipLogs(download, [{ from: track, to: join(album, "01 - First.flac"), disc: 1 }]),
    [],
  );
  assert.equal(await readFile(join(album, "Album.log"), "utf8"), "kept rip");
});

test("a folder left with only album art and rip logs goes, and one with other files stays", async () => {
  const root = join(state.baseDir, "emptied-library");
  const gone = join(root, "The Band", "Album");
  await put(join(gone, "cover.jpg"));
  await put(join(gone, "Album.log"));
  await put(join(gone, "Album.CUE"));
  const stays = join(root, "The Band", "Other");
  await put(join(stays, "Other.log"));
  await put(join(stays, "notes.txt"));

  await removeEmptiedFolder(gone, root);
  await removeEmptiedFolder(stays, root);

  assert.deepEqual(await readdir(join(root, "The Band")), ["Other"]);
});
