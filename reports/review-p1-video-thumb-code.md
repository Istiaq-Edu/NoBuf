# Phase-1 Rust Review — video-grid-thumbnails (adversarial, vs spec REV-2)

Reviewer: fresh-eyes code reviewer (read-only). Scope: uncommitted diff on `dev` (11 modified + 3 new files).
Spec: `docs/specs/2026-09-07-video-grid-thumbnails-design.md` §2.2/§2.4/§2.8.
Build: `cargo check --no-default-features` PASS · `cargo check --tests --no-default-features` PASS (cargo test NOT run — parent owns it).
Every claim below was verified against source at the cited file:line, including grammers rev d07f96f sources and two empirical probes (see "Verified-correct" §V, VI).

---

## Findings

### [P1] Disk-cache LRU bounds (20MB/1000 files) are never enforced on the tier-A and tier-B write paths

**Claim:** Spec §2.4 makes the video-thumbs cache a *pruned-not-wiped* cache with hard bounds ("Prune: LRU at 20MB / 1000 files"). `prune_video_thumb_cache` is only ever called from `cmd_cache_video_thumb` (tier C). Tier-A (listing-time spawn) and tier-B (`serve` closure inside `cmd_get_video_thumb`) write via `write_thumb_atomic` with **no prune call at all** — and tier C only happens for videos *without* Telegram thumbs. For channel-mirrored content (the common case — every video has thumbs), the cache grows without any bound: listing a 5,000-video folder once writes 5,000 files (~25–150MB at the spec's 2–30KB/thumb), permanently exceeding both bounds until the user runs clean-cache. The `pruned-not-wiped` class designation (the entire justification for `app_cache_dir` over the wiped `thumbnails/` dir, spec rev-2 P0) assumes pruning actually runs.

**Evidence:**
- Tier-A write, no prune: `app/src-tauri/src/commands/fs.rs:1912-1920` (spawn → `video_thumb_path` → `write_thumb_atomic`, nothing else)
- Tier-B write, no prune: `app/src-tauri/src/commands/video_thumb.rs:351-357` (`serve` closure: `let _ = write_thumb_atomic(&cache_path, bytes);` — no prune)
- Only prune call sites: `app/src-tauri/src/commands/video_thumb.rs:476-478` (inside `cmd_cache_video_thumb`), plus the `prune_video_thumb_cache` wrapper itself at `:185-187`
- Bounds constants (correct per spec): `video_thumb.rs:29-30`

**Suggested fix:** Prune once per listing after the tier-A loop in `cmd_get_files` (not per-spawn — 500 spawns × read_dir would be its own problem), and inside `serve()` after a successful tier-B write. Amortize if desired (e.g. prune only when a cheap `read_dir` count crosses 2× the cap), but the invariant "every write path can trigger eviction" must hold.

---

### [P2] Tier-A video gate is mime-only; spec §2.2(a) says "video mime/ext"

**Claim:** Spec §2.2(a) scopes tier-A extraction to "Media::Document with video mime/ext". The implementation checks only `mime_type().starts_with("video/")`; a video document with `mime_type: None` (real for files uploaded by some older clients) but a `.mkv`/`.mp4` filename skips the free listing-time write. Self-healing (tier-B's `extract_inline_thumb` has no video check, `video_thumb.rs:194-204`, so the on-demand path still gets the stripped bytes), so the cost is one extra cmd invoke + possible `get_messages_by_id` per affected card rather than a correctness break.

**Evidence:** `app/src-tauri/src/commands/fs.rs:1905-1906` (`matches!(&doc, Media::Document(d) if d.mime_type().map(|m| m.starts_with("video/")).unwrap_or(false))`) — no ext fallback; the ext is only computed later at `:1941`.

**Suggested fix:** Add the ext fallback the spec names (cheap: `file_ext` ∈ video set OR mime starts_with `video/`), or amend the spec to mime-only and note the tier-B self-heal.

---

### [P2] Vault purge fires only in `cmd_vault_lock` — hide-while-unlocked + restart, and wipe_ids/reset, leave hidden-content thumbs on disk

**Claim:** The only purge trigger is `cmd_vault_lock`. Three paths strand hidden content's thumbnails with no purge ever firing: (1) hide folder while unlocked (hide requires no lock, `vault.rs:344-383`), quit the app — the vault re-locks at next launch (`VaultUnlocked` starts false, `vault.rs:303-306`), but no startup purge exists, so the locked app boots with hidden-content JPEGs on disk; (2) `cmd_vault_wipe_ids` (`vault.rs:490-500`) and (3) `cmd_vault_reset` (`vault.rs:467-482`) both clear the ID lists and re-lock **without purging** — after either, the purge prefix set is forgotten, so those thumbnails can never be prefix-purged (only clean-cache/full-dir wipe or LRU eviction removes them). App-level serving stays gated (`vault_denied` in both commands, `video_thumb.rs:267-276, 294-296, 463-465`), so there is no in-app leak — but the spec's own threat framing ("a JPEG frame is content — strictly worse than the filename-leak threat model", §2.2e) argues the disk lifetime should end when the ids die, not only at lock. Mitigating context: the stream cache already retains *full videos* of hidden content past lock (dominant pre-existing class), so this is a parity gap, not a new worst-case.

**Evidence:** purge call site (lock only): `app/src-tauri/src/commands/vault.rs:458-462`; no purge in `cmd_vault_hide` (`:344-383`), `cmd_vault_wipe_ids` (`:490-500`), `cmd_vault_reset` (`:467-482`); no startup purge anywhere in `lib.rs` (grep `purge_video_thumbs` → vault.rs:462 only); re-lock-at-startup semantics: `vault.rs:303-306` comment.

**Suggested fix:** Extract a `purge_hidden_video_thumbs(&app, &store)` helper and call it from lock, wipe_ids, reset, and once at startup after state init (store ids are known before any listing can run). Cheap (one read_dir per event) and closes all three paths.

---

### [P2] Three of six spec §2.8 Rust test classes are missing — including the vault gate, which has zero coverage

**Claim:** Spec §2.8 lists six Rust unit-test classes. Implemented: size selection (4 tests, `video_thumb.rs:523-553`), folder-key/i64::MIN derivation (`:506-520`), atomic write (`:556-563`), prune bounds (`:566-600`). Missing: (a) "Stripped-to-JPEG branch: `to_data()` empty-vec ≠ error" — `extract_inline_thumb`'s emptiness branch (`video_thumb.rs:197-201`) has no test (a `Media::Document` with a `PhotoStrippedSize` of malformed bytes is constructible from tl types headlessly); (b) "media_cache hit/miss/expiry-refresh-retry flow (mock)" — the FILE_REFERENCE_EXPIRED retry (`:407-440`) is completely untested; (c) "Vault gate: hidden+locked folder → Err" — `vault_denied` (`:267-276`) is untestable as written because it needs an `AppHandle`; it was not extracted as a pure predicate the way `search_result_keeps` was (`vault.rs:241-254`), so the security-relevant gate has no regression test at all.

**Evidence:** test inventory `video_thumb.rs:501-601` vs spec `docs/specs/2026-09-07-video-grid-thumbnails-design.md:165-170`; pure-predicate precedent `vault.rs:241-254`.

**Suggested fix:** Extract `vault_denied_ids(hidden: &Option<(Vec<i64>,Vec<i64>,Vec<i64>)>, folder_id: Option<i64>) -> bool` (mirror `search_result_keeps`) and unit-test it; add an `extract_inline_thumb` test with an empty-payload stripped size; the refresh-retry flow needs a client mock — if that's out of scope for phase 1, say so in the spec rather than silently dropping it.

---

### [P2] Purge prefix is hand-built separately from the filename scheme — the coupling is unpinned and security-relevant

**Claim:** `purge_video_thumbs_for_peers` builds `format!("{}_", id)` prefixes (`video_thumb.rs:486`) while `video_thumb_filename` independently builds `format!("{}_{}.jpg", folder_key, message_id)` (`:57-62`). Nothing asserts that a filename produced by the one is matched by the prefix of the other. If anyone changes the filename scheme (e.g. adds a width suffix for tier-C frames, or switches key encoding), the vault purge silently becomes a no-op — exactly the class of silent security regression the repo's source-level tests exist to prevent (`vault.rs:760-779`). Byte-level check of the current strings confirms they do match today (verified with `od -c`: prefix is `{id}_` with no stray whitespace).

**Evidence:** `video_thumb.rs:486` vs `:57-62`; filename test asserts only construction, not purge-match: `:506-514`; source-level-test precedent: `vault.rs:768-778`.

**Suggested fix:** Add a test: `assert!(video_thumb_filename(Some(id), 42).starts_with(&format!("{}_", id)))` for a couple of ids incl. a negative one, or better, derive the purge prefix via `video_thumb_filename(id, 0)` prefix-extraction so there is one source of truth.

---

### [P2] `write_thumb_atomic`: Windows rename fails when the destination exists — concurrent writers diverge by platform, and crashed `.tmp` files are never swept

**Claim:** (1) `std::fs::rename` on Windows fails with os error 183 if the destination exists; on POSIX it atomically replaces. Concurrent same-key writers are real here: tier-A spawn (listing) can race a tier-B `serve()` write or a tier-C `cmd_cache_video_thumb` write for the same message. Outcome today: on Windows the loser's write is silently discarded (`let _ =` / `if !path.exists()` narrows but does not close the TOCTOU window, `fs.rs:1914`); on POSIX the last writer wins — so a tier-A low-res stripped thumb can overwrite an already-cached 320px tier-C frame. Content stays a *valid* thumbnail either way (same message), so this is quality/consistency, not corruption — but the cross-platform divergence is undocumented. (2) If the app dies between `fs::write(&tmp)` and `rename`, the `.tmp` file lingers forever: prune skips non-jpg extensions (`video_thumb.rs:162`), so stale temps never count toward bounds and never evict. Only `cmd_clean_cache` (full dir wipe, `preview.rs:183-190`) removes them.

**Evidence:** `video_thumb.rs:128-136` (write tmp → rename, no exists-handling); prune extension filter `:162`; tier-A exists-check `fs.rs:1914`; discard-on-error `video_thumb.rs:352` (`let _ =`).

**Suggested fix:** On Windows-semantics targets, `let _ = std::fs::remove_file(path);` before the rename (or use `fs::rename` after an explicit remove, keeping the POSIX replace behavior identical), and have prune delete `*.jpg.tmp` files older than some threshold (or just count/evict them too).

---

### [P2] "home" vs own-peer key duality duplicates cache entries for the same saved-messages file

**Claim:** Spec §2.4: "Key derives from the FILE's source peer." For a saved-messages video, the main listing calls `cmd_get_files(folder_id=None)` → disk key `home_{id}.jpg` (`video_thumb.rs:58-61`), while the same file surfaced by global search carries `folder_id = Some(own_user_id)` (`fs.rs:2008-2012`, `Peer::User(u) => Some(u.user_id)`) → disk key `{own_user_id}_{id}.jpg`. Same peer, same message, two persistent entries: the search-view card misses the listing-written thumb, re-fetches via tier B, and stores a second copy. Note this mirrors a **pre-existing** split in `media_cache` (`server.rs:916` maps "home"/"me"/"null" → `i64::MIN`, while search-side peers key by raw id), but the PR is the first to persist it to disk.

**Evidence:** `video_thumb.rs:57-62` (filename from `folder_id` verbatim); `fs.rs:2008-2012` (search folder_id derivation); `server.rs:908-916` (the pre-existing `i64::MIN` canonicalization for home).

**Suggested fix:** Normalize at the derivation seam: in `cmd_search_global`, map `Peer::User(u) if u.user_id == own_id → None` (own id is available from the session), or make `video_thumb_filename` canonicalize "own peer" → `home`. If left as-is, document it as accepted duplication (bounded: 2× per affected file).

---

### [NIT] `has_any_thumb` counts `PhotoSize::Empty` as available

**Claim:** grammers' `PhotoSize::Empty(SizeEmpty)` means "image with this thumbnail is unavailable" (photo_sizes.rs:168-171 in rev d07f96f), but `has_any_thumb` (`video_thumb.rs:209-212`) only checks `!doc.thumbs().is_empty()`. A document whose thumbs vec contains only an Empty variant reports `thumb_available=true`, the frontend attempts tier B, and tier B deterministically returns `"none"` (`extract_inline_thumb` → None for Empty; `network_thumb_candidates` filters Size/Progressive only) — one wasted cmd invoke (+ possible `get_messages_by_id`) per such card before tier C.

**Evidence:** `video_thumb.rs:209-212` vs grammers `types/photo_sizes.rs:168-171, 22-30` (variant semantics) and `:137-152` (`to_data`/`to_raw_input_location` both None for Empty).

**Suggested fix:** In `has_any_thumb`/`has_any_thumb_raw`, require at least one variant that is Stripped/Cached/Path (inline) or Size/Progressive (downloadable) — i.e. the same predicate tier B actually succeeds on.

---

### [NIT] `extract_inline_thumb` accepts the `Path` variant payload as "JPEG" — no magic check on the tier-A/B ingest path

**Claim:** `to_data()` returns `Some(bytes)` for `PhotoSize::Path`, whose payload is an SVG path-command string (sticker outline), not image bytes (grammers photo_sizes.rs `PathSize`). `extract_inline_thumb` would happily write that string into the cache as `{key}_{id}.jpg`. Video documents never carry PathSize thumbs in practice (sticker-only), and the frontend onError-evict path (spec §3 case 5) contains the damage — but `cmd_cache_video_thumb` already demonstrates the right guard (`FF D8` magic, `video_thumb.rs:471-473`); the tier-A/B ingest path just lacks it.

**Evidence:** `video_thumb.rs:194-204` (no magic check) vs `:470-473` (magic check on the tier-C path); grammers `photo_sizes.rs` `impl Downloadable for PhotoSize → Path(size) => Some(size.data())`.

**Suggested fix:** Share the `FF D8` check: have `extract_inline_thumb` (or `serve`) reject non-JPEG payloads the same way, so all three ingest paths validate identically.

---

### [NIT] Letter-deviations from spec §2.2(b)/(f): new module instead of preview.rs; `source` enum superset; error-string casing

**Claim:** (1) Spec §2.2(b)/(f) places the commands in `preview.rs`; the implementation creates `commands/video_thumb.rs` — all five registration sites were updated consistently (mod.rs:193/212, lib.rs:539-540, build.rs:39-40, capabilities/default.json:60-61, autogenerated tomls verified on disk), so this is a documented-deviation-worthy improvement (preview.rs is already 300+ lines), but it should be recorded. (2) `VideoThumbResult.source` adds `"cache"` beyond the spec's `"stripped"|"network"|"none"` — useful for Phase 2, but the spec enum should be amended so the frontend contract is authoritative. (3) The gate error is `Err("Vault locked")` (capital V) vs spec's `Err("vault locked")` — Phase 2 must not string-match the spec's casing.

**Evidence:** `video_thumb.rs:1-601` (module), `:261` (`source: "cache"` in the doc list), `:295` (`"Vault locked"`); spec lines 87-108.

**Suggested fix:** Note the module move in the spec; add `"cache"` to the spec's source enum; pick one canonical error string and pin it in both spec and Phase-2 code.

---

### [NIT] `cmd_search_global` reimplements `has_any_thumb_raw`'s Document arm inline

**Claim:** The search push site computes `doc.thumbs.as_ref().map(|t| !t.is_empty()).unwrap_or(false)` inline (`fs.rs:2020`) — exactly the body of `has_any_thumb_raw`'s Document arm (`video_thumb.rs:219-228`), which the same diff added and already uses at the two other listing sites (`normal_chats.rs:711`, `public_channels.rs:786`). Equivalent today, but two copies of the thumbs-presence predicate can drift (e.g. if the Empty-variant fix above lands in only one).

**Evidence:** `fs.rs:2020` vs `video_thumb.rs:222-225`.

**Suggested fix:** At the search site the media is already destructured to a `&tl Document`, so either call `has_any_thumb_raw(&tl::enums::MessageMedia::Document(d_ref))` or add a `has_thumbs_on_doc(&tl::types::Document) -> bool` helper used by both.

---

### [NIT] Byte-bound prune test asserts a looser bound than the code produces; comment mismatches

**Claim:** `prune_enforces_byte_bound` writes 4×1024B files with a 1500B cap; the loop evicts until total ≤ 1500, which lands at **1** file (1024 ≤ 1500; 2048 > 1500). The test asserts `remaining <= 2` and the comment says "(2 files)". It still catches a fully-broken byte bound (4 files would fail), but it would not catch an off-by-one that stops one eviction early (2 files would pass while the loop should have reached 1).

**Evidence:** `video_thumb.rs:579-590` (comment "→ evictions until total ≤ 1500 (2 files)", assertion `remaining <= 2`).

**Suggested fix:** Assert `remaining == 1` (and drop the parenthetical) so the exact eviction count is pinned.

---

### [NIT] `models.rs` serde-default justification cites payloads that don't exist

**Claim:** The comment says "serde default keeps older persisted payloads parsing", but `FileMetadata` is never deserialized from persisted state anywhere in the crate (IPC responses are serialize-only; no command takes a `FileMetadata` argument, no storage reads it — grep across `src/`). The `#[serde(default)]` is harmless and future-proof, but the stated reason is vacuous as of this diff.

**Evidence:** `models.rs:126-131`; grep `FileMetadata` → constructed at fs.rs:1947/2016, normal_chats.rs:704, public_channels.rs:779 only (all serializing outward).

**Suggested fix:** Reword to "forward-compat if FileMetadata is ever round-tripped" or drop the comment.

---

## Verified-correct (checked, no finding)

**A. `cmd_get_video_thumb` tier order matches spec §2.2(b) exactly.** Vault gate first (`video_thumb.rs:294-296`), disk read with LRU touch + corrupt-evict (`:299-313`), `media_cache` keyed `(folder_key, message_id)` with the `i64::MIN` sentinel — same convention as `server.rs:916` (`media_cache_folder_key`, `video_thumb.rs:75-77`) —, miss → single `get_messages_by_id` + cache write-back (`:328-349`), stripped tier zero-network with emptiness-not-Err branch (`:360-362` via `extract_inline_thumb:194-204`), network tier with `can_transfer` gate **before** `iter_download` (`:381-385`), `none` result for tier C (`:378, 447`), disk write before every non-none return (`serve` closure `:351-357`, called at `:361, 428, 450`).

**B. Semaphore + throttle per chunk matches the `server.rs:1773-1778` invariant literally.** `video_thumb.rs:391-395` acquires the permit, awaits `throttle_api_calls`, then `iter.next()` — permit dropped at block end, exactly the documented pattern (`server.rs:1773-1778`). It is the **same** `Arc<Semaphore>` instance (`state.download_semaphore`, `lib.rs:271`, `commands/mod.rs:42`) the HTTP server uses, so a thumb download fairly competes with /stream for the 2 slots — the unified-concurrency invariant the spec demands. Lock ordering is one-way (semaphore → rate_limiter mutex); no deadlock. `tokio::task::yield_now` after each chunk (`:399`) is extra fairness, harmless. `iter_download` on a Size/Progressive PhotoSize issues `upload.GetFile` with `thumb_size` set (grammers `photo_sizes.rs:188-206`); `pick_target` only ever returns Size/Progressive (`network_thumb_candidates` filter, `:89-99`), so the network path never accidentally short-circuits to PreDownloaded.

**C. FILE_REFERENCE_EXPIRED retry-once is live code, not dead string-matching.** Verified in grammers rev d07f96f: `InvocationError::Display` renders `RpcError` as `"request error: rpc error {code}: {name}"` (`grammers-mtsender/src/errors.rs:232-242`, name field `:91`), so `e.to_string().contains("FILE_REFERENCE")` genuinely matches; the retry path re-fetches, overwrites the cache entry, re-checks inline bytes, rebuilds the download iter, and clears the partial buffer (`video_thumb.rs:407-440`), retrying exactly once (`refetch_attempted` flag). The stale-ref premise itself is real (grammers `client/files.rs:103` TODO).

**D. Tier-A spawn is correctly fire-and-forget with no Send/lifetime hazard.** All captures are owned/Send (`ah: AppHandle` clone, `fid: Option<i64>` copy, `mid: i32` copy, `jpeg: Vec<u8>` moved); `doc`/`state`/`client` are NOT captured — `extract_inline_thumb` runs before the spawn (`fs.rs:1908-1920`). Listing latency impact is O(stripped-thumb bytes) of synchronous work (thumbs vec clone + to_data) — microseconds per video; the disk write is off the listing path. `!path.exists()` inside the spawn prevents clobbering an existing (possibly tier-C, higher-quality) entry.

**E. `pick_network_thumb` indexing and preference are correct and mutation-pinned.** Candidates carry indices into the FULL thumbs vec (`enumerate` before `filter_map`, `video_thumb.rs:86-100`); `pick_target` does `thumbs.into_iter().nth(idx)` (`:373`). Widest ≤ 400 prefers the ~320 "m" rung; all-over-cap falls to the narrowest (`:107-124`). Mutation analysis: reverting the ≤400 cap fails `pick_returns_thumb_index_not_candidate_index` (`:527-534`, 800px candidate would win) AND `pick_falls_to_smallest_when_all_over_cap` (`:546-553`); indexing into the candidate array instead of the thumbs vec fails the first test's expected `Some(1)`.

**F. `/thumb` hardening verified end-to-end.** `max_bytes=5242880` on the /stream input URL (`server.rs:7670-7674`) is honored by the /stream clamp at `server.rs:1089-1099` — which applies to BOTH the Range-header path and the no-Range full-GET path (start_byte 0). `w` param clamps to [64,1024] with 228 default (`server.rs:7692-7700`); the stale `?t=` doc comment is fixed to `time` (`:7638`). The existing seekbar-hover caller sends only `time` + `duration`, no `w` (`useThumbnailExtractor.ts:2470-2471`) → 228 default preserved, no regression. `Fmp4Query` is shared by 6 endpoints (`server.rs:2561…7613`) but `w` is consumed only by `/thumb`; unknown/ignored params behave identically pre/post change (serde ignores unknown fields), so no cross-endpoint break. `#[serde(default)]` on `Option<u32>` is redundant but harmless.

**G. Vault lock purge id lists are correct.** All three scopes concatenated (`vault.rs:458-462`) and the purge prefix-matches every file in the dir regardless of extension (`video_thumb.rs:484-495`) — including `.jpg.tmp` stragglers, so no content leaks via temp files at lock time. Prefix bytes verified with `od -c` (no stray whitespace).

**H. Registration is complete at every site.** `mod.rs` (`pub mod` + `pub use`, :193/:212), `lib.rs` `generate_handler` (:539-540), `build.rs` command manifest (:39-40), `capabilities/default.json` (:60-61) with identifiers matching the autogenerated tomls (`allow-cmd-get-video-thumb` / `allow-cmd-cache-video-thumb`, verified file contents on disk). The Tauri-2 ACL trap the spec warns about (rev-2, spec line 49) is avoided.

**I. `thumb_available` is frontend-safe.** `#[serde(default)]` present; `Dashboard.tsx:474-478` spreads `...f` so the new field flows through untouched — same runtime-only pattern `folder_id` already uses (spec §1, line 33); `TelegramFile` (app/src/types.ts:1-9) is unchanged, no type break for Phase 1.

**J. Nothing existing broke.** `cmd_get_files`' new `app_handle` param is Tauri-injected (frontend invoke unchanged — `Dashboard.tsx:474` passes `folderId` only). The source-level guard test `search_call_site_wraps_both_push_sites_in_fs_source` still matches: its counted strings `if !vault::search_result_keeps(&hidden, folder_id) {` and `files.push(FileMetadata {` are both intact in the modified `cmd_search_global` (`fs.rs:2013-2016`), guard:push ratio unchanged at 1:1. All five `FileMetadata` construction sites gained `thumb_available` (fs.rs:1949, fs.rs:2020, normal_chats.rs:711, public_channels.rs:786). `cmd_clean_cache` signature unchanged; the video-thumbs wipe is additive (`preview.rs:183-190`, spec §2.2(g)).

**K. Empirical: `touch_mtime` works on Windows.** Probed on this machine (rustc-built binary): open-for-write + `set_len(same_len)` DOES refresh mtime on NTFS (before: 1h-old, after: now). The LRU read-touch is real, not a silent no-op. (The code comment calling it "metadata-only" is imprecise — it's a same-length truncation — but the behavior is correct.)

**L. `has_any_thumb_raw` handles the None/empty cases.** `doc.thumbs: Option<Vec<PhotoSize>>` → `map(|t| !t.is_empty()).unwrap_or(false)` for both None and Some(empty); `Document::Empty` arm → false; non-Document media → false (`video_thumb.rs:217-231`).

**M. Bandwidth accounting per spec §2.7.** Tier-B gated via `can_transfer` before download and counted via `add_down(thumb_size_bytes)` on success only (`video_thumb.rs:382-385, 449`); tier-A/B stripped bytes are zero-network and correctly uncounted; tier-C /stream traffic uncounted, as the spec documents.

**N. `cargo check` (lib + tests, `--no-default-features`): PASS** — including the new `#[cfg(test)]` module. `cargo test` intentionally not run (parent runs it).

---

## Summary

**P0: 0 · P1: 1 · P2: 6 · NIT: 6.**

The core command is a faithful, careful implementation of spec §2.2(b) — tier order, vault gate, media_cache keying, the semaphore+throttle invariant (verified to share the exact semaphore instance with /stream), the FILE_REFERENCE retry (verified live against grammers' Display impl), and the bandwidth gate all check out, and the pure helpers are genuinely mutation-pinned. The one finding that matters is operational, not architectural: **the cache-bounds invariant (§2.4) is only enforced on the tier-C write path**, so the dominant tier-A path can grow the "pruned-not-wiped" cache without any bound. The vault story is gated correctly at the app level but strands thumbnails on three non-lock paths (worth the cheap helper-extraction fix). Remaining findings are hardening and spec-letter alignments.
