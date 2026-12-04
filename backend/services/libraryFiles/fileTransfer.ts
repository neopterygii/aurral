import { createReadStream, constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { asAppError } from "../../../lib/errors.ts";
import { withExclusivePublish } from "../downloadUtils.ts";

export const TRANSFER_MODES = new Set<unknown>(["move", "copy", "hardlink"]);

type TransferMode = "move" | "copy" | "hardlink";

const LINK_UNSUPPORTED = new Set<string | undefined>([
  "EPERM",
  "ENOTSUP",
  "EOPNOTSUPP",
  "ENOSYS",
  "EMLINK",
]);
const SIDECAR_EXTENSIONS = [".lrc"];
export const ALBUM_IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".webp", ".gif"]);
// A CD rip's log and cue sheet are the album's provenance: the log holds each
// track's CRC and the cue the disc's table of contents. Aurral keeps them with
// the album the way it keeps album art.
const RIP_LOG_EXTENSIONS = new Set([".log", ".cue"]);

export const isRipLogFile = (filePath: string) =>
  RIP_LOG_EXTENSIONS.has(path.extname(filePath).toLowerCase());

async function digest(filePath: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) {
    if (Buffer.isBuffer(chunk)) hash.update(chunk);
  }
  return hash.digest("hex");
}

export async function filesIdentical(left: string, right: string) {
  const [a, b] = await Promise.all([fs.stat(left), fs.stat(right)]);
  if (!a.isFile() || !b.isFile()) return false;
  if (a.dev === b.dev && a.ino === b.ino) return true;
  if (a.size !== b.size) return false;
  const [leftDigest, rightDigest] = await Promise.all([digest(left), digest(right)]);
  return leftDigest === rightDigest;
}

export const LINKED_FOLDER_REASON =
  "A folder on the way to its Library name is a link, which the Library scan does not follow, so Aurral left this file where it is.";

// The Library scan does not follow linked folders, so music filed through one
// would drop out of the Library.
export async function passesThroughLinkedFolder(root: string, target: string) {
  let current = path.resolve(root);
  for (const part of path.relative(current, path.dirname(target)).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const stat = await fs.lstat(current).catch(() => null);
    if (!stat) return false;
    if (stat.isSymbolicLink()) return true;
  }
  return false;
}

export async function isSameFile(left: string, right: string) {
  const [a, b] = await Promise.all([fs.stat(left), fs.stat(right)]);
  return a.dev === b.dev && a.ino === b.ino;
}

const temporaryPath = (target: string) =>
  path.join(path.dirname(target), `.aurral-transfer-${process.pid}-${randomUUID()}.tmp`);

async function linkOrRenameNew(from: string, target: string) {
  await withExclusivePublish(async () => {
    try {
      await fs.link(from, target);
    } catch (error) {
      if (!LINK_UNSUPPORTED.has(String(asAppError(error)?.code))) throw error;
      if (await fs.lstat(target).catch(() => null)) {
        throw Object.assign(new Error(`File exists: ${target}`), { code: "EEXIST" });
      }
      await fs.rename(from, target);
      return;
    }
    await fs.unlink(from);
  });
}

async function copyNew(source: string, target: string) {
  const temporary = temporaryPath(target);
  try {
    await fs.copyFile(source, temporary, fsConstants.COPYFILE_FICLONE);
    const [from, to] = await Promise.all([fs.stat(source), fs.stat(temporary)]);
    if (from.size !== to.size) throw new Error("The copy did not match the source size");
    await fs.utimes(temporary, from.atime, from.mtime);
    await linkOrRenameNew(temporary, target);
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => {});
  }
}

// Never replaces an existing target: a taken name fails with EEXIST.
export async function placeFile(source: string, target: string, mode: TransferMode) {
  await fs.mkdir(path.dirname(target), { recursive: true });
  if (mode === "hardlink") {
    await withExclusivePublish(() => fs.link(source, target));
    return;
  }
  if (mode === "copy") {
    await copyNew(source, target);
    return;
  }
  try {
    await linkOrRenameNew(source, target);
  } catch (error) {
    if (asAppError(error)?.code !== "EXDEV") throw error;
    await copyNew(source, target);
    await fs.unlink(source);
  }
}

export async function transferSidecars(source: string, target: string, mode: TransferMode) {
  const sourceBase = source.slice(0, -path.extname(source).length);
  const targetBase = target.slice(0, -path.extname(target).length);
  const placed = [];
  for (const extension of SIDECAR_EXTENSIONS) {
    const from = `${sourceBase}${extension}`;
    if (!(await fs.lstat(from).catch(() => null))?.isFile()) continue;
    try {
      await placeFile(from, `${targetBase}${extension}`, mode);
      placed.push(extension);
    } catch (error) {
      if (asAppError(error)?.code !== "EEXIST") throw error;
    }
  }
  return placed;
}

export async function removeSidecars(filePath: string) {
  const base = filePath.slice(0, -path.extname(filePath).length);
  for (const extension of SIDECAR_EXTENSIONS) await fs.rm(`${base}${extension}`, { force: true });
}

// A folder that has only album art and rip logs left once its music is gone
// goes too.
export async function removeEmptiedFolder(directory: string, stopAt: string) {
  const root = path.resolve(stopAt);
  const folder = path.resolve(directory);
  if (!folder.startsWith(`${root}${path.sep}`)) return;
  const entries = await fs.readdir(folder, { withFileTypes: true }).catch(() => null);
  if (!entries) return;
  if (
    entries.some(
      (entry) =>
        !entry.isFile() ||
        !(
          ALBUM_IMAGE_EXTENSIONS.has(path.extname(entry.name).toLowerCase()) ||
          isRipLogFile(entry.name)
        ),
    )
  ) {
    return;
  }
  for (const entry of entries) await fs.rm(path.join(folder, entry.name), { force: true });
  await removeEmptyDirectories(folder, root);
}

export type FiledAlbumFile = { from: string; to: string; disc: number };

// Copies the rip logs a download brought into the folders its tracks were
// filed in. A log belongs to the tracks beside it, or below it when it sits
// above disc folders. On an album with several discs, a log beside one disc's
// tracks takes the disc in its name, so each disc keeps its own. A log already
// in place is left as it is.
export async function keepRipLogs(downloadDir: string, filed: FiledAlbumFile[]) {
  if (filed.length === 0) return [];
  const entries = await fs.readdir(downloadDir, { recursive: true }).catch(() => []);
  return fileRipLogs(
    entries
      .map(String)
      .filter(isRipLogFile)
      .sort()
      .map((log) => path.join(downloadDir, log)),
    filed,
  );
}

// Files the given rip logs, as keepRipLogs does, when the source knows which
// logs it downloaded, such as the logs of a Soulseek folder.
export async function fileRipLogs(logs: string[], filed: FiledAlbumFile[]) {
  if (filed.length === 0) return [];
  const albumDiscs = new Set(filed.map((file) => file.disc));
  const kept: string[] = [];
  for (const from of logs) {
    if (!isRipLogFile(from)) continue;
    const log = path.basename(from);
    const folder = path.dirname(from);
    const beside = filed.filter((file) => path.dirname(file.from) === folder);
    const tracks = beside.length
      ? beside
      : filed.filter((file) => file.from.startsWith(`${folder}${path.sep}`));
    const [first] = tracks;
    if (!first || !(await fs.lstat(from).catch(() => null))?.isFile()) continue;
    const discs = new Set(tracks.map((file) => file.disc));
    const extension = path.extname(log);
    const name =
      albumDiscs.size > 1 && discs.size === 1
        ? `${path.basename(log, extension)} (Disc ${first.disc})${extension}`
        : path.basename(log);
    const target = path.join(path.dirname(first.to), name);
    try {
      await fs.copyFile(from, target, fsConstants.COPYFILE_EXCL);
      kept.push(target);
    } catch (error) {
      if (asAppError(error)?.code !== "EEXIST") throw error;
    }
  }
  return kept;
}

const HARDLINK_REASONS: Partial<Record<string, string>> = {
  EXDEV:
    "The source folder and the Library folder are on different filesystems or mounts. In Docker, mount one parent folder that holds both.",
};

export async function probeHardlink(sourceFile: string, targetDirectory: string) {
  const probe = path.join(targetDirectory, `.aurral-link-check-${process.pid}-${randomUUID()}`);
  try {
    await fs.mkdir(targetDirectory, { recursive: true });
    await fs.link(sourceFile, probe);
    await fs.unlink(probe);
    return { available: true, reason: null };
  } catch (error) {
    await fs.rm(probe, { force: true }).catch(() => {});
    const failure = asAppError(error);
    return {
      available: false,
      reason:
        (failure?.code === undefined ? undefined : HARDLINK_REASONS[failure.code]) ||
        `This filesystem does not allow hardlinks here (${failure?.code || failure?.message || "unknown error"}).`,
    };
  }
}

export async function removeEmptyDirectories(directory: string, stopAt: string) {
  const root = path.resolve(stopAt);
  let current = path.resolve(directory);
  while (current !== root && current.startsWith(`${root}${path.sep}`)) {
    try {
      await fs.rmdir(current);
    } catch {
      return;
    }
    current = path.dirname(current);
  }
}
