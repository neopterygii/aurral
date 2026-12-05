import { getLibraryForAlbumIds } from "./libraryQueryService.ts";
import { resolveAurralOwnedTrackJob } from "./libraryTrackResearchService.ts";
import { downloadTracker, type DownloadJob } from "./downloadJobs/downloadTracker.ts";
import { withCompilationCredit } from "./downloadJobs/compilationCredit.ts";
import { readReleaseManifest } from "./releaseResolver.ts";
import { finalizeQualityUpgradeFailure } from "./qualityUpgradeOutcome.ts";
import { recordTrackJobQueued } from "./aurralHistoryService.ts";

function currentSource(job: DownloadJob) {
  const source = job.downloadSource;
  if (source === "slskd") {
    return job.remoteUsername && job.remoteFilename
      ? { source, key: `${job.remoteUsername}\0${job.remoteFilename}` }
      : null;
  }
  if (!job.releaseGuid) return null;
  if (source === "usenet" || source === "qbittorrent" || source === "tidarr") {
    if (!job.albumMbid) return null;
    return {
      source,
      key: job.releaseGuid.startsWith("album:") ? job.releaseGuid : `album:${job.releaseGuid}`,
    };
  }
  // Older album grabs stored a bare Deezer ID, indistinguishable from a track ID.
  if (source === "deemix" && job.releaseGuid.startsWith("album:"))
    return { source, key: job.releaseGuid };
  if (source === "ytdlp") return { source, key: job.releaseGuid };
  return null;
}

export function planLibraryAlbumResearch(albumId: unknown) {
  const id = Number(albumId);
  const library = Number.isSafeInteger(id) && id > 0 ? getLibraryForAlbumIds({ ids: [id] }) : null;
  const skippedReasons = { notAurralOwned: 0, alreadySearching: 0, unknownSource: 0 };
  const candidates: { job: DownloadJob; source: string; key: string }[] = [];
  let owned = 0;
  for (const track of library?.tracks || []) {
    const job = resolveAurralOwnedTrackJob({ trackId: track.id, albumId: id });
    if (!job) {
      skippedReasons.notAurralOwned += 1;
      continue;
    }
    owned += 1;
    if (downloadTracker.findActiveUpgradeJob(job)) {
      skippedReasons.alreadySearching += 1;
      continue;
    }
    const origin = currentSource(job);
    if (!origin) {
      skippedReasons.unknownSource += 1;
      continue;
    }
    candidates.push({ job, ...origin });
  }
  return {
    candidates,
    listedReleaseMbid: library?.albums[0]?.metadata?.trackList?.release || null,
    owned,
    queued: candidates.length,
    skipped: Object.values(skippedReasons).reduce((sum, count) => sum + count, 0),
    skippedReasons,
  };
}

export async function researchLibraryAlbum(albumId: unknown) {
  const plan = planLibraryAlbumResearch(albumId);
  const ids: string[] = [];
  try {
    const first = plan.candidates[0]?.job;
    const listedManifest =
      first && plan.listedReleaseMbid
        ? (await readReleaseManifest(first.albumMbid, plan.listedReleaseMbid)).manifest
        : null;
    const manifest =
      listedManifest ||
      (first ? (await readReleaseManifest(first.albumMbid, first.releaseMbid)).manifest : null);
    for (const candidate of plan.candidates) {
      const job = await withCompilationCredit(candidate.job.id);
      const origin = job && currentSource(job);
      if (!origin) {
        plan.skippedReasons.unknownSource += 1;
        plan.skipped += 1;
        continue;
      }
      const id = downloadTracker.addReplacementSearchJob(
        listedManifest && job ? { ...job, releaseMbid: listedManifest.releaseMbid } : job,
      );
      if (!id) {
        plan.skippedReasons.alreadySearching += 1;
        plan.skipped += 1;
        continue;
      }
      ids.push(id);
      downloadTracker.recordDeniedSource(id, origin.source, origin.key);
      recordTrackJobQueued(downloadTracker.getJob(id));
    }
    const leader = ids[0];
    if (manifest && leader) {
      if (
        !downloadTracker.enqueueDownloadPipeline(leader, {
          release: manifest,
          albumResearchJobIds: ids,
        })
      )
        throw new Error("Could not queue an album replacement search");
      for (const id of ids) {
        const job = downloadTracker.getJob(id);
        if (job?.status === "pending" && !downloadTracker.isSlskdDispatched(id))
          await finalizeQualityUpgradeFailure(job, "Track is not on the album's release");
      }
    } else {
      for (const id of ids) {
        if (!downloadTracker.enqueueDownloadPipeline(id))
          throw new Error("Could not queue an album replacement search");
      }
    }
    return {
      success: true,
      queued: ids.length,
      skipped: plan.skipped,
      skippedReasons: plan.skippedReasons,
    };
  } catch (error) {
    for (const id of ids) {
      const job = downloadTracker.getJob(id);
      if (job)
        await finalizeQualityUpgradeFailure(job, "Could not queue an album replacement search");
    }
    throw error;
  }
}
