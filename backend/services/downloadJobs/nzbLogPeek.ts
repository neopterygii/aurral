import * as v from "valibot";
import createCache from "../apiClients/simpleCache.ts";
import { logger } from "../logger.ts";
import { prowlarrClient } from "../prowlarrClient.ts";
import { classifyAdvertisedQuality } from "../qualityProfileModel.ts";
import type { rankUsenetReleases, UsenetRelease } from "./usenetReleaseSearch.ts";

const nzbs = createCache<Buffer>(30 * 60, 30);
const PEEK_TIMEOUT_MS = 3000;
const nzbSubjects = v.looseObject({
  nzb: v.looseObject({
    file: v.optional(v.array(v.looseObject({ "@_subject": v.optional(v.string(), "") })), []),
  }),
});

export async function fetchUsenetNzb(release: UsenetRelease, signal?: AbortSignal) {
  const cached = nzbs.get(release.downloadUrl);
  if (cached) return cached;
  const content = await prowlarrClient.downloadNzb(release.downloadUrl, release, { signal });
  nzbs.set(release.downloadUrl, content);
  return content;
}

async function hasPostedLog(content: Buffer) {
  const { XMLParser } = await import("fast-xml-parser");
  const parsed: unknown = new XMLParser({
    ignoreAttributes: false,
    htmlEntities: true,
    parseAttributeValue: false,
    isArray: (name) => name === "file",
  }).parse(content.toString("utf8"));
  const subjects = v.safeParse(nzbSubjects, parsed);
  return (
    subjects.success &&
    subjects.output.nzb.file.some((file) => /"[^"\r\n]+\.log"\s+yEnc\b/iu.test(file["@_subject"]))
  );
}

export async function preferPostedLog(candidates: ReturnType<typeof rankUsenetReleases>) {
  const first = candidates[0];
  if (!first) return candidates;
  const tier = classifyAdvertisedQuality(first.raw.release.title, null);
  const group = [];
  for (const candidate of candidates.slice(0, 3)) {
    if (
      classifyAdvertisedQuality(candidate.raw.release.title, null) !== tier ||
      Math.abs(first.score - candidate.score) > 5
    )
      break;
    group.push(candidate);
  }
  if (group.length < 2) return candidates;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const logs = await Promise.race([
      Promise.all(
        group.map(async ({ raw }) =>
          hasPostedLog(await fetchUsenetNzb(raw.release, controller.signal)),
        ),
      ),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), PEEK_TIMEOUT_MS);
      }),
    ]);
    const index = logs?.findIndex(Boolean) ?? -1;
    const winner = group[index];
    if (index < 1 || !winner) return candidates;
    logger.info("usenet", "Preferred a tied release with a posted rip log", {
      previousTitle: first.raw.release.title,
      releaseTitle: winner.raw.release.title,
    });
    return [winner, ...candidates.filter((candidate) => candidate !== winner)];
  } catch {
    return candidates;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
