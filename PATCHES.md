# Patches carried on `archive`

`archive` is upstream (lklynet/aurral) plus the changes below, built by `.github/workflows/archive-image.yml`
into `ghcr.io/neopterygii/aurral:archive`. Base: upstream `main` at 6aca6bf5 (2026-12-03), because the
archive plugin needs #2365, which isn't in 3.2.0. Move the base to the v3.3.0 tag when it ships.
Process and plan: the private `aurral-archive` project.

| Patch                                                                                                                                                                                                                   | Kind               | Upstream issue/PR                  | Status  | Drop when            |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ | ---------------------------------- | ------- | -------------------- |
| `Dockerfile`: extra layer with `flac`, `python3-pil`, `python3-numpy` for the archive plugin                                                                                                                            | ours               | none (plugin tooling)              | carried | never                |
| `.github/workflows/archive-image.yml` and this file                                                                                                                                                                     | ours               | none                               | carried | never                |
| Keep a download's `.log`/`.cue` with the album, Usenet, torrents and Soulseek, and prefer a Soulseek folder with a log at the same quality (`feat/keep-rip-logs`)                                                       | upstream candidate | issue #2521, PR not opened yet     | carried | upstream releases it |
| Prefer CD over web over vinyl between otherwise equal Usenet releases (`feat/usenet-source-preference`, written by Gemini 4 Neon)                                                                                       | upstream candidate | needs an issue first               | carried | upstream releases it |
| Read the top tied Usenet album NZBs and put one with a posted `.log` first (`feat/usenet-nzb-log-peek`, written by Codex gpt-6.1-sol)                                                                                   | upstream candidate | needs an issue first               | carried | upstream releases it |
| Album menu "Re-search": replacement searches for every Aurral-owned track as one release attempt, rejecting each current source; unfilled tracks keep their files (`feat/album-research`, written by Codex gpt-6.1-sol) | upstream candidate | needs an issue first (draft ready) | carried | upstream releases it |
