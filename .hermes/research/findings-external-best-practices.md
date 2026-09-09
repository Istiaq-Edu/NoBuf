# External best practices: concurrent overlapping range-request storms on a shared low-bandwidth source (2026-09-09)

Research agent deliverable for the cold-open thumbnail/duration storm (see `2026-09-09-thumb-storm-evidence.md` for defects Q1–Q7, constraints, success criteria). All patterns below carry source URLs. Where a pattern does NOT transfer to our constraints (single ~1.14MB/s serialized Telegram transport, 10s MSE timeout, Windows file locks, grammers pinned), that is stated explicitly.

---

## Area 1 — Request coalescing / singleflight for range reads

### 1a. Go `golang.org/x/sync/singleflight` (canonical wait-group pattern)

Sources:
- https://pkg.go.dev/golang.org/x/sync/singleflight (API reference)
- https://victoriametrics.com/blog/go-singleflight/ (line-by-line internals incl. source of `Do`)
- https://rednafi.com/go/request-coalescing/ (production wiring, cancellation pitfalls)

Mechanics (from the VictoriaMetrics walkthrough of the ~150-line implementation):
- A `Group` is a mutex + `map[key]*call`. First caller creates a `call`, adds it to the map, and runs the function; concurrent callers find the in-flight `call`, increment `c.dups`, and block on `c.wg.Wait()`. When the runner finishes it sets `c.val/c.err` and does `c.wg.Done()` — **waiters are released only after the result fields are written** (result-then-signal ordering).
- **Failure propagation**: "If the first request returns an error or panics, that same error or panic will propagate to all the other goroutines waiting for the result." Panics are re-panicked in waiters (`panicError` check after `wg.Wait()`). One failure hits the whole waiter group — that is the design, not a bug.
- `DoChan` returns a `<-chan Result` so waiters can `select` against their own deadline — **each waiter can bail out independently without killing the shared call**.
- `Forget(key)` removes the key from the map so the *next* `Do` starts a fresh call instead of joining a known-bad in-flight one; it does NOT cancel the in-flight call.
- Canonical shared-context hygiene (rednafi): the shared fetch must run on a **detached context** (`context.WithoutCancel` in Go) with its **own timeout**, not the first caller's context — otherwise the first caller cancelling takes down every waiter. This is exactly the class of bug we have (one subscriber's cancellation superseding the download others depend on).

### 1b. Varnish busy object + waiting list (per-object coalescing, with wake pacing)

Sources:
- https://docs.varnish-software.com/book/what-is-varnish/under-the-hood/ (busy object, waiting list, `rush_exponent`, hit-for-miss, streaming)
- https://info.varnish-software.com/blog/two-minutes-tech-tuesdays-request-coalescing (overview)

Mechanics:
- Per-object **waiting list**: "The first request for this object will result in the creation of a busy object... While the busy object is in place, all subsequent requests for this resource are put on the waiting list. As soon as the response is ready for delivery, all items on the waiting list can be satisfied."
- **Wake pacing**: `rush_exponent` (default 3) — when the fetch completes, waiting requests are released in growing batches (3, then 9, then 27) "to make sure the kernel doesn't choke on a sudden increase of activity."
- **Streaming**: with `beresp.do_stream` on, the body is delivered to clients *as it is being received*; the doc is explicit that "this of course has the side effect that fetch failures become visible to the clients." Turning streaming off means waiters only see a response after the whole object is in — failures then never surface mid-body.
- **Failure/uncacheable handling**: if the fetched object cannot be cached (no proper TTL), the first waiter is satisfied but "the other waiting list items are kept" waiting / re-processed — Varnish's own docs flag this as the pathological case. The fix is `hit-for-miss`: cache the *decision not to cache* (default 120s) so subsequent requests **bypass the waiting list** instead of serializing behind it.

### 1c. Fastly request collapsing (edge case taxonomy — the most complete public spec)

Source: https://www.fastly.com/documentation/guides/concepts/cache/request-collapsing/

Key semantics directly relevant to us:
- "Streaming miss": a late request can **join an in-progress response** — "the new request will receive all the response data we have buffered so far, and will then receive a copy of any new data that arrives until the response from origin is complete." (This is the pattern for our subscribers tailing an active download at an offset.)
- On fetch error/timeout: "some of the queued requests will be taken off the queue and processed — likely creating new fetches and new queues because there is no hit-for-pass object in the cache to prevent queues forming... an average user might have to wait for many sequential backend fetch attempts" — i.e., **waiter-retry loops are the documented failure mode**; they recommend failing fast instead.
- **Max wait time**: `if (time.elapsed > 1s) { error 601 "waiting too long"; }` in `vcl_miss` — fail queued requests quickly rather than leaving them in lengthy queues. "The result will be a much faster and more predictable end user latency, and much lower origin traffic when the origin is exhibiting problems, at the expense of a potentially slightly higher number of errors."
- Uncacheable-response warning: consecutive (not concurrent) origin requests — "in some cases this can create extreme response times of several minutes."

### 1d. nginx `proxy_cache_lock` family (bounded lock with age + timeout)

Sources:
- https://nginx.org/en/docs/http/ngx_http_proxy_module.html (directive semantics)
- https://blog.nginx.org/blog/smart-efficient-byte-range-caching-nginx (byte-range cache-lock deployment)
- https://github.com/mauricioabreu/learn-request-coalescing (nginx-vs-Varnish coalescing demo)

Directive semantics (from the official docs):
- `proxy_cache_lock on`: "only one request at a time will be allowed to populate a new cache element... Other requests of the same cache element will either wait for a response to appear in the cache or the cache lock for this element to be released."
- `proxy_cache_lock_age` (default 5s): if the filling request hasn't completed in this time, **one more request** may be passed upstream — a bounded "the filler might be dead" escape valve (max 2 in flight, not a herd).
- `proxy_cache_lock_timeout` (default 5s): when the wait times out, the waiter's request **is passed upstream unmodified** (Range header preserved) but its response is **not cached** — so a timed-out waiter cannot pollute the cache or block others.
- `proxy_cache_max_range_offset`: ranges beyond an offset bypass the cache entirely — a cheap way to keep tail-range probes (our MKV EOF cue reads at 1.0–1.6GB offsets) from interacting with the cache-fill machinery at all.

### 1e. Squid collapsed_forwarding (conservative default: OFF)

Source: https://www.squid-cache.org/Doc/config/collapsed_forwarding/

Squid merges concurrent requests "before Squid knows whether the response is going to be cachable" — waiters bet on cacheability. The doc is explicit that it is **disabled by default** because "enabling collapsed forwarding needlessly delays forwarding requests that look cachable (when they are collapsed) but then need to be forwarded individually anyway because they end up being for uncachable content." Production evidence for coalescing only when the outcome is reliably reusable (CERN Frontier squids for HEP jobs: https://twiki.cern.ch/twiki/bin/view/Frontier/InstallSquid).

### 1f. nginx slice module (CDN-style fixed-size chunk coalescing)

Sources:
- https://nginx.org/en/docs/http/ngx_http_slice_module.html
- https://blog.nginx.org/blog/smart-efficient-byte-range-caching-nginx

The slice module converts arbitrary range requests into fixed 1MB-aligned subrequests (`slice 1m; proxy_cache_key $uri$slice_range; proxy_set_header Range $slice_range;`), each independently cacheable and independently lock-protected. nginx guidance: "Set the slice size to a value small enough that each segment can be transferred quickly (for example, within a second or two)" — but too small causes "excessive memory and file descriptor usage." Slicing also detects ETag changes across segments and aborts (content changed under it).

### 1g. Cloudflare Concurrent Streaming Acceleration (removing the lock for *streaming* waiters)

Source: https://blog.cloudflare.com/introducing-concurrent-streaming-acceleration/

CDNs "typically need to pull the entire file into cache before serving additional viewers" because of the cache lock; Cloudflare's change: "deliver un-cached files to multiple clients simultaneously while we pull the file once from the origin... multiple clients to be able to safely read from a single file while it's still being written." Result: "cache lock wait time" P99 dropped 1.5s → ~0. This is the industrial-scale version of our "N subscribers reading one active download."

### 1h. Rust `moka` (Rust-native coalescing for futures)

Source: https://docs.rs/moka/latest/moka/future/struct.Cache.html

`get_with` / `try_get_with` "guarantee that concurrent calls on the same not-existing key are coalesced into one evaluation of the `init` future. Only one of the calls evaluates its future, and other calls wait for that future to resolve." `try_get_with` propagates the error to all waiters (like singleflight). Values are stored behind cheap `Arc` clones. This is the ready-made Rust equivalent of singleflight — but note it coalesces whole-value loads, not range/streaming reads, and an error result is *not* cached (retry-friendly).

### MAPPED-TO-US (Area 1)

- **Q7 (coalescer design)**: The universal shape across Go/Varnish/Fastly/nginx is: one `call`/busy-object per key; a waiter list; **result/bytes written before waiters are woken** (singleflight sets `c.val` before `wg.Done()`; our `server.rs:1370-1384` reads assume bytes ≤ `progress` are readable — publishing progress before flush violates exactly this invariant, Q1). In Rust terms: per-message `Arc<Download>` holding a `watch` channel for committed bytes; **publish progress only after write+flush completes** (fixes the `failed to fill whole buffer` race); `broadcast`/notify to wake all subscribers, not per-subscriber polling.
- **Q7 (no cross-source supersession)**: singleflight's detached-context rule is the direct precedent: the shared download must not be cancellable by *any single subscriber* (today's "partial, superseded" zombie-cancel is the anti-pattern; Fastly's docs describe the same waiter-retry cascade we produce). `Forget()` is the sanctioned escape: drop the map entry so the *next* request starts fresh, but let the old call finish or be cancelled by its own timeout — never by a new arrival.
- **Q2 (short read handling)**: nginx `proxy_cache_lock_timeout` gives the model: a waiter that can't be satisfied in bounded time proceeds on its own **without caching its result** (no pollution); Fastly's `time.elapsed > 1s → error 601` gives the model for failing fast instead of queue-serializing. Our subscriber short-completes (`bytes_remaining > 0`) currently end the stream silently — the equivalent behavior at a CDN is "fetch failure visible to clients" (Varnish `do_stream`), which they accept only because the client can retry the **same range** cheaply. At 1.14MB/s it is NOT cheap — so our subscriber should either (a) wait-for-progress and retry the read from the cache file (bytes already flushed are still valid), or (b) fail the request cleanly with a retryable status so the frontend backs off — never re-trigger a fresh 2–5MB bootstrap (the `MIN_BOOTSTRAP_CACHED_BYTES=5MB` + 4KB-fragment loop).
- **Q3 (overlapping ranges, not just identical)**: none of the HTTP caches coalesce *partially overlapping* ranges into one request — Varnish/Fastly/Squid key on the whole object, nginx-slice keys on aligned slices. The production answer to overlap is **canonicalization into fixed-size slices** (nginx slice): quantize every range read (thumb tail probe, duration probes, playback bootstrap) to common chunk boundaries so different consumers naturally share chunks. That is the strongest single pattern to import: it converts "overlapping storm" into "same key" which every coalescer can then handle.

**Does not transfer**: distributed/fleet-level coalescing (Redis per-key locks, Fastly shielding, Envoy per-cluster anything) — we are one process with one transport. Varnish's `rush_exponent` wake-pacing targets kernel socket pressure, not a 1.14MB/s MTProto pipe (though pacing subscriber wakeups is still polite). nginx `proxy_cache_use_stale updating` (serve stale while refilling) has no analog — our disk cache *is* the only copy; there is no older version to serve.

---

## Area 2 — Range proxy behavior on upstream truncation mid-body

### 2a. RFC 9110 (semantics)

Source: https://www.rfc-editor.org/rfc/rfc9110.txt (sections quoted verbatim below)

- **§14.2 (Range)**: "A server MAY ignore the Range header field. However, origin servers and intermediate caches ought to support byte ranges when possible, since they support **efficient recovery from partially failed transfers** and partial retrieval of large representations." — Range requests are *the* sanctioned recovery mechanism; a short transfer is expected to be re-requested, not treated as fatal.
- **§15.3.7 (206 Partial Content)**: "A server that supports range requests will usually attempt to satisfy all of the requested ranges... However, a server might want to send only a subset of the data requested for reasons of its own... **Since a 206 response is self-descriptive, the client can still understand a response that only partially satisfies its range request.** A client MUST inspect a 206 response's Content-Type and Content-Range field(s) to determine **what parts are enclosed and whether additional requests are needed.**" — i.e., a short 206 is not an error; the client computes the received sub-range from Content-Range and requests the remainder. This directly answers "retry same range or fail?": **continue from the first missing byte** (RFC-style partial-progress continuation), not blind same-range retry (which re-downloads what you already hold).
- **§15.3.7.3 (Combining Parts)**: "A response might transfer only a subrange of a representation **if the connection closed prematurely** or if the request used one or more Range specifications... These ranges can only be safely combined if they all have in common the same strong validator... If the union consists of the entire range of the representation, then the client MUST process the combined response as if it were a complete 200 (OK) response... Otherwise, the client MUST process the set of continuous ranges as... an incomplete 200 (OK) response if the combined response is a prefix of the representation..." — formal backing for "keep what you got, fetch the rest."
- **§15.6.2/15.6.4 (502/503)**: 502 = "received an invalid response from an inbound server"; 503 = "temporary overload... which will likely be alleviated after some delay. The server MAY send a Retry-After header field... to suggest an appropriate amount of time for the client to wait before retrying." — the correct statuses for upstream transport failure are **retryable** ones, never 404 (our /duration dead-mark bug, which made a probe I/O error permanent for the session).

### 2b. Proxy behavior on upstream truncation (nginx/Envoy)

Sources:
- nginx error semantics, widely documented (e.g., https://www.netdata.cloud/guides/nginx/nginx-upstream-prematurely-closed-connection/ and countless S/O threads): when the upstream closes mid-body, nginx logs "upstream prematurely closed connection while reading upstream" and returns **502 Bad Gateway** to the client — it does not silently deliver a short body when Content-Length was declared. For a proxy that already sent status+headers and is streaming, the connection to the client is aborted (client sees a network error / truncated chunked stream), which RFC 9110 §6.1 notes is "indistinguishable from an incomplete response" absent transport-level framing.
- Envoy retry policy: https://www.envoyproxy.io/docs/envoy/latest/configuration/http/http_filters/router_filter — `x-envoy-retry-on` includes `reset` (retry on upstream reset), `connect-failure`, and `retriable-status-codes`; i.e., **mid-stream resets are classified as retryable events**, and Envoy bounds the retry volume per cluster (retry budget) instead of letting every failed stream retry freely.

### MAPPED-TO-US (Area 2)

- **Q2/Q1 (short subscriber read)**: The RFC answer is partial-progress continuation: our subscriber already knows `bytes_remaining`; the correct behavior on a short cache read is to (1) treat bytes actually flushed to the cache file as valid (RFC 9110 §15.3.7.3 lets you keep the received subrange), (2) **continue from the next missing offset** — wait for the active download's committed-bytes watermark to advance, then read again — and only fail the HTTP request (with a **retryable** 502/503 + Retry-After semantics, not 404) when the underlying download itself dies or a wait budget expires. Retrying the *identical* range from scratch is the one behavior the RFC explicitly makes unnecessary ("efficient recovery from partially failed transfers").
- **/duration dead-marking**: probe failure due to truncated I/O must map to 502/503 (temporary), reserving 404 for "probed cleanly and no duration exists" — this matches RFC 9110's 502/503 semantics and the success criterion "transport failure NEVER dead-marks."
- **Our HTTP surface**: since we stream with chunked encoding and already-acknowledged short bodies (`server.rs:1418-1425` comment), a mid-stream abort is invisible-but-detectable to the frontend only as a truncated chunked body. nginx/Envoy precedent says: prefer to fail the *request* (retryable status) before streaming starts when the cache read already came up short — the frontend then retries cheaply via its own dedupe/pacing layer (Area 3) instead of the backend silently re-bootstrapping.

**Does not transfer**: Strong-validator combining (ETag/If-Range) — Telegram files are immutable per message, so we don't need validators; the "representation" identity is just (chat, msg_id). Multi-range (`multipart/byteranges`) requests — grammers/Telegram transport doesn't map to multi-range GETs; we issue sequential `upload.getFile` offsets.

---

## Area 3 — Thundering-herd / burst pacing for fan-out fetches

### 3a. Browsers: Chromium HTTP cache (single-writer/multi-reader + race handling)

Source: https://www.chromium.org/developers/design-documents/network-stack/http-cache/

- "The cache implements a **single writer - multiple reader lock** so that only one network request for the same resource is in flight at any given time." The docs are candid about the cost: "it forces requests to wait until a previous request finishes downloading a resource (the Writer) before they can start reading from it, **which is particularly troublesome for long lived requests**. Simply bypassing the cache for subsequent requests is not a viable solution as it will introduce consistency problems" — i.e., Chrome accepts the wait, and does NOT spawn parallel fetches for the same resource.
- **Sparse entries**: byte-range requests opt the resource into a sparse entry; "the HttpCache::Transaction will synthesize network byte-range requests as needed" for missing parts — the cache itself decides which sub-ranges to fetch, merging callers' demands. Truncated entries similarly re-fetch "the remainder of the resource" via byte-range — continuation, not restart.
- This is the exact client-side analog of our coordinator: per-resource Writer, readers wait, ranges synthesized centrally.

### 3b. Data libraries: TanStack Query / SWR / Apollo (promise-sharing dedupe + cancellation)

Sources:
- https://github.com/TanStack/query/discussions/608 (maintainer answers)
- https://swr.vercel.app/docs/advanced/performance (deduplication)
- https://tanstack.com/query/latest/docs/framework/react/comparison (batching)

- TanStack Query: "React Query does this automatically by **tracking and sharing promises via the query key**. So if 3 requests to fetch the same query are made close to each other, the first will actually fire, create a promise, and the next two will use the promise created by the first. One request, one promise, three promise resolutions." Dedupe window = "made while a request for a specific key is already in-flight" (in-flight-window, not a time window). Mutations are explicitly NOT deduped ("they have side-effects... not idempotent").
- Cancellation: `refetch` with `cancelRefetch: true` (default) — "Per default, a currently running request will be **cancelled before a new request is made**." Cancellation semantics are per-key and last-write-wins, but crucially the shared promise means only ONE network request ever exists to cancel.
- SWR: same key rendered N times at once → "only 1 network request will be made"; `dedupingInterval` (default 2000ms) additionally suppresses repeated requests within a window even if the first already finished.

### 3c. Rate-limiting algorithm choice for burst pacing

Sources:
- https://arcjet.com/learn/rate-limiting-guide ("Choose token bucket for controlled bursts...")
- https://www.digitalapplied.com/blog/api-rate-limiting-strategies-2026-engineering-reference (fixed window allows 2x boundary bursts; sliding window counter near-exact)
- https://medium.com/@tihomir.manushev/token-bucket-vs-sliding-window-the-rate-limiting-choice-that-shapes-your-apis-behavior-e04fb2646ee5 (token bucket forgives bursts; sliding window enforces smoothness)

Consensus: token bucket if you want to admit a controlled burst then smooth; fixed window is cheapest but doubles burst at boundaries; per-key serialization is the strictest.

### MAPPED-TO-US (Area 3)

- **Q6 (frontend burst on folder open)**: The library precedent is uniform: **per-key promise sharing + a small admission window**. For our `useVideoCardThumb.ts`: one in-flight promise per `msg_id` shared between the static-thumb fetch and the duration probe (or better: one backend endpoint doing both — Q4 — so the frontend *can't* fork readers); a module-level `Map<msg_id, Promise>` with in-flight-window dedupe is the TanStack pattern and is ~20 lines. For the N-cards-at-once burst: a **token-bucket** (capacity ≈ 2–3, refill ≈ 1 per 300–500ms) in front of the dispatch queue gives a controlled burst then smooth pacing — matches the backend's global 300ms limiter instead of fighting it (today's 429 self-collision is fixed-window behavior: all N arrive in one window, half get 429).
- **Cancellation semantics**: TanStack's default (`cancelRefetch: true` → abort current, start new) is fine for idempotent GETs over HTTP, but our backend abort has 5MB bootstrap costs — so our frontend should default to the opposite: **don't abort an in-flight probe on unmount/remount** (React strict-mode double-mount is a classic storm trigger); let the shared promise resolve and cache the result. Chrome's single-writer lock exists precisely because parallel same-resource fetches are worse than waiting.
- **Per-key serialization vs bucket**: for distinct messages (different msg_ids), a bucket paces the herd; for the SAME message, hard per-key serialization (one in-flight reader per msg_id) is what Chrome does. We need both layers: bucket across keys, single-flight within a key.

**Does not transfer**: SWR's `dedupingInterval` time-window dedupe is keyed on *completed* requests; our problem is in-flight dedupe, which TanStack's in-flight-window already covers. Browser cache consistency arguments ("going back in time") don't apply — Telegram message files are immutable, so we can cache far more aggressively than Chrome can.

---

## Area 4 — Thumbnail/preview generation pipelines at scale

### 4a. YouTube storyboards (pregenerated sprite grids)

Sources:
- https://www.mux.com/articles/extract-thumbnails-from-a-video-with-ffmpeg (I-frame selection, storyboard definition)
- https://dev.to/masonwritescode/build-scrub-bar-thumbnail-previews-with-ffmpeg-and-a-webvtt-sprite-3ei2 and https://nikodev1.medium.com/storyboard-thumbnails-the-scrub-bar-previews-your-players-are-missing-8ee4182ea5f4 (sprite+WebVTT pipeline)
- Reverse-engineering of YouTube's format (L0/L1/L2 tile grids, `sb0/sb1/sb2` storyboard spec URLs): https://www.reddit.com/r/youtubedl/comments/14q8hbe/how_does_the_youtube_storyboard_parser_work_sb0/

The pattern everywhere: **thumbnails are pregenerated at ingest into a single sprite sheet** (grid of small frames + a VTT/index mapping time → sprite cell). "One HTTP request loads all thumbnails instead of dozens of individual requests" (Mux). YouTube goes further with multi-level sprites: coarse L0 (few large cells) loads first; finer L1/L2 tile grids load on demand — a progressive-detail ladder. Nobody extracts preview frames on demand from the original video at hover time; hover previews are always served from pre-generated derivatives.

### 4b. I-frame-aligned sampling (cost bounding)

Source: https://www.mux.com/articles/extract-thumbnails-from-a-video-with-ffmpeg

I-frame extraction (`select='eq(pict_type,I)'`) is "the most time and resource efficient way" — I-frames are self-contained (no dependent-frame decoding), and they cluster at scene changes. Drawback: irregular spacing. The practical bound for storyboards: "one thumbnail every 5-10 seconds provides good coverage" — i.e., tens of frames per video, not thousands.

### 4c. Plex/Jellyfin (server-side pregeneration at scan time, not on demand)

Sources:
- https://github.com/stevezau/media_preview_generator (tool generating Plex/Emby/Jellyfin preview thumbnails)
- https://forums.plex.tv/t/gpu-accelerated-tool-that-generates-plex-video-preview-thumbnails-much-faster/937084 (GPU acceleration of the same job)
- https://www.reddit.com/r/PleX/comments/xtuq6p/how_to_deleterecreate_video_preview_thumbnails/ (10s-interval thumbs ≈ 1.3GB per 1TB library — bounded, known cost)

Plex/Emby/Jellyfin generate preview thumbnails **as a background batch job when media is added/scanned** (configurable interval or chapter-marker aligned), offline from any user interaction. The cost is bounded and known (~0.13% of library size at 10s interval). On-demand generation at view time is explicitly avoided because it competes with playback I/O.

### 4d. Fast seek + tail reads (why our MKV probes hurt)

Sources:
- https://tech-couch.com/post/extracting-video-covers-thumbnails-and-previews-with-ffmpeg (`-ss` before `-i` = input seeking = cheap; after `-i` = decode-through = expensive)
- nginx slice blog (above): bandwidth-constrained origins punish unaligned/oversized reads.

ffmpeg's `-ss` before `-i` does a container-level seek; for MKV with cues at EOF, that seek requires the ~250KB–2MB tail read first. There is no public writeup specifically on "preview generation from S3 via ranged reads" beyond the general pricing math (S3 GETs bill per request + per GB retrieved: https://aws.amazon.com/s3/pricing/), but the principle is identical to ours: every seek over a slow pipe costs a full round-trip + read of the containing chunk, so pipelines either (a) pregenerate (YouTube/Plex) or (b) chunk-cache with aligned slices (nginx slice) so repeated probes hit disk.

### MAPPED-TO-US (Area 4)

- **Q4 (merge duration+thumb into one pass)**: Supported by every pipeline pattern: one ffmpeg invocation per file that both probes (duration from container metadata, no full scan) and extracts one frame — tech-couch's `-ss <t> -i ... -frames:v 1` with input-side seek. One process, one set of ranged reads (head → tail cues → one mid-file keyframe), then both /thumb and /duration are served from that single result. This collapses the "two concurrent range-readers on the same message" storm input at the source. (Verify: ffprobe duration for MKV comes from the header segment + tail cues; a single `ffmpeg -i` printout already contains Duration — the superuser thread https://superuser.com/questions/550540/how-to-get-video-duration-in-seconds-ffmpeg shows the `Duration: 00:39:43.08` line is right there in stderr — so ONE invocation genuinely covers both.)
- **Q5 (Telegram `video_thumbs`)**: Confirmed real and fetchable: the TL `document` constructor has `video_thumbs:flags.1?Vector<VideoSize>` and `videoSize#de33b094` carries `type` ("v" = video preview in MPEG-4 format), `w`, `h`, `size`, `video_start_ts`. The download path is `inputDocumentFileLocation` with `thumb_size` = the VideoSize `type` string (source: https://core.telegram.org/api/files and https://core.telegram.org/constructor/documentAttributeVideo). grammers doesn't map it, but raw TL is already used for document thumbs in our code — same mechanism, different `thumb_size` value. **BUT**: the schema says the server generates this for "videos, GIFs and animated profile pictures" — availability for arbitrary user-uploaded MKV/TS documents is unverified from public docs; it must be tested against real files before relying on it. If present, the MPEG-4 preview video is a tiny dedicated file (like photo thumbs), fetched in one small download — zero ffmpeg, zero tail reads, zero local extraction. That is exactly the "pregenerated derivative" pattern from YouTube/Plex. Caveat: it's a video preview, not a still; a still can be decoded from its first frames cheaply since it's small.
- **Hover previews**: the sprite/storyboard pattern says: don't extract N frames per hover. Either use the `video_thumbs` MPEG-4 preview for hover (play the tiny mp4), or extract one keyframe-aligned still at ingest-to-cache time and reuse it. Keyframe alignment (Mux I-frame guidance) matters because a non-keyframe still needs the whole GOP decoded over the wire — at 1.14MB/s that's the difference between a 100KB read and a 2MB read.
- **Pregeneration timing**: Plex generates at scan; we can't (files live on Telegram). The nginx-slice-aligned hybrid is the right adaptation: quantize probe reads to slice boundaries so the *first* view's probe reads populate reusable chunks, and subsequent messages' probes in the same folder hit whatever's shared.

**Does not transfer**: GPU-accelerated batch generation (Plex forum tooling) — our bottleneck is transport, not CPU. YouTube's multi-level sprite ladder is overkill for a grid of ~6 cards. S3 per-request pricing math doesn't apply (Telegram bills nothing per request but rate-limits instead — the constraint is FLOOD_PREMIUM_WAIT, not dollars).

---

## Area 5 — Bounded pools, per-key serialization, priority lanes

### 5a. Envoy circuit breakers + retry budgets (bounded outstanding work per cluster)

Sources:
- https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/circuit_breaking
- https://www.envoyproxy.io/docs/envoy/latest/api-v3/config/cluster/v3/circuit_breaker.proto
- GEP-3388 (retry budgets as the modern replacement for static max_retries): https://gateway-api.sigs.k8s.io/geps/gep-3388/

Envoy's model: per-cluster-per-priority limits on **max connections, max pending requests, max requests, max active retries**; overflow → immediate backpressure (fail fast, `x-envoy-overloaded`) rather than unbounded queues. "In general we recommend using retry budgets" — a *percentage* of the active request volume (default budget: 20% of active requests plus 3) instead of a static retry cap, so retry volume can never dominate real traffic. Per-priority tracking "allows different components of the distributed system to be tuned independently."

### 5b. Envoy priority levels (P0 spills to P1 only under pressure)

Source: https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/load_balancing/priority

All traffic goes to the highest-priority (P0) group while it's healthy; load "trickles" to lower priorities as P0 saturates/degrades, governed by an overprovisioning factor (1.4). The load never *stops* going to P0 — priority is about **who gets capacity first under contention**, and lower priorities only receive the spillover.

### 5c. Semaphore patterns (bounded parallelism per key class)

Sources:
- https://dev.to (Bounded Parallelism in Go: The Semaphore Pattern) and https://bytelearn.dev/07-semaphore-bounded-concurrency/ — weighted semaphore acquired around each unit of work; the rest queue.
- https://levelup.gitconnected.com (Go semaphore pattern: split 100 concurrent requests into 5×20 lanes)

The standard production shape for "one in-flight fetch per key with bounded queues": a shared semaphore for total concurrency + a per-key single-flight (Area 1) beneath it, so the semaphore bounds *distinct keys in flight* while per-key coalescing bounds *requests per key*. Priority is achieved either by separate semaphores per class (simple, static) or a priority-queue-backed dispatcher (oneuptime's "priority-based request queue": heap + sync + worker pool — https://oneuptime.com/blog/post/2026-01-25-request-coalescing/view is the same family).

### MAPPED-TO-US (Area 5)

- **Q7 (bounded lanes)**: Direct translation of Envoy's four limits onto our Telegram transport: (1) max active downloads per message = 1 (per-key single-flight — the busy-object); (2) max total active Telegram downloads = existing global semaphore; (3) max pending waiters per message (reject/fail-fast beyond it, Envoy `max_pending_requests`); (4) **max active retries** — the log's "Retrying in 3s (attempt 1/3)" firing while the app exits shows retries need a budget tied to aliveness, not just attempts. A retry budget (≤20% of active fetches) would have prevented the retry-storm-on-shutdown.
- **Priority lanes (playback > metadata)**: our `setPlaybackBusy` yield is a 2-class priority system; Envoy's refinement is that the low-priority lane should *keep a trickle* rather than fully starve (overprovisioning), and that high-priority traffic preempts *queue position*, not in-flight work — i.e., a metadata download already holding the semaphore finishes its current chunk (cheap, bounded) and then yields; it is not cancelled mid-flight (cancellation is what creates 4KB orphan fragments and the supersede cascade). Two semaphores (playback capacity reserved, metadata borrowing) is the static-lane version; simplest correct form: single semaphore + priority-ordered queue for admission.
- **Fail fast on overflow**: Envoy's `x-envoy-overloaded` analog for us is the 429 the backend already emits — the bug is that the frontend burst *causes* it. Backend bounding (pending-waiter cap) + frontend bucket (Area 3) together close the loop; either alone re-creates the storm from one side.

**Does not transfer**: Envoy's health-score/overprovisioning arithmetic (1.4 factor, integer health) — that's for fleet endpoint management, not a single remote transport. Connection-pool multiplexing (HTTP/2 streams) — MTProto has its own connection model; grammers is pinned so we work at the download-scheduler level only. gRPC-style per-channel HTTP/2 concurrenct stream limits have no MTProto equivalent.

---

## Summary matrix (pattern → defect)

| Pattern | Source | Maps to |
|---|---|---|
| singleflight: result-before-wake, detached shared context, error broadcast to waiters, `Forget` | pkg.go.dev/singleflight; victoriametrics.com; rednafi.com | Q1, Q2, Q7 |
| Varnish busy object + waiting list + hit-for-miss bypass | docs.varnish-software.com | Q7 |
| Fastly streaming-miss join + max-wait fail-fast | fastly.com request-collapsing doc | Q2, Q7 |
| nginx cache_lock_age/timeout (bounded wait, no-cache on timeout) | nginx.org docs | Q2 |
| nginx slice: canonical chunking so overlapping ranges become identical keys | nginx.org slice module + blog | Q3, Q7 |
| Cloudflare CSA: N readers on one in-flight write | blog.cloudflare.com | Q7 |
| moka get_with/try_get_with: Rust-native coalescing | docs.rs/moka | Q7 (implementation shortcut) |
| RFC 9110 §14.2/§15.3.7(.3): short 206 = partial progress; continue from first missing byte; 502/503 retryable | rfc-editor.org | Q2, /duration dead-mark |
| Chromium single-writer/multi-reader cache lock; sparse entries; synthesize range fills | chromium.org HTTP cache design | Q3, Q6 (don't parallel-fetch same resource) |
| TanStack/SWR promise-sharing dedupe (in-flight window); deliberate no-cancel on remount | github.com/TanStack/query#608; swr.vercel.app | Q6 |
| Token bucket (small capacity) for folder-open burst pacing | arcjet.com; digitalapplied.com | Q6 |
| Pregenerated sprites / I-frame sampling / one-ffmpeg-pass | mux.com; tech-couch.com | Q4 |
| Telegram `video_thumbs` (VideoSize type "v", inputDocumentFileLocation.thumb_size) | core.telegram.org/api/files | Q5 (feasible via raw TL; availability unverified — test) |
| Envoy retry budget + per-priority circuit breakers; fail fast on overflow | envoyproxy.io circuit breaking | Q7, retries-on-exit |
| Envoy priority levels: spill-over not starvation, preempt queue position not in-flight work | envoyproxy.io priority levels | Q7 (playback > metadata) |

## Honest gaps

- No public writeup found on coalescing *partially overlapping* byte ranges into one upstream request (all systems canonicalize to object/slice keys instead — the nginx-slice quantization is the industry answer, not range-merging).
- No first-party engineering blog from YouTube/Netflix on storyboard *generation* infrastructure (only reverse-engineering and format docs); Plex/Jellyfin knowledge is from forums/tooling, not official design docs.
- Telegram `video_thumbs` availability for arbitrary large MKV/TS documents is not documented anywhere — must be verified empirically against real files (the TL schema only guarantees the field exists in the constructor).
- Chrome's disk-cache "race protection" internals (eviction racing with writers) are documented at the design level (chromium.org) but the exact modern code path is not publicly walked through; the single-writer/multi-reader statement is the authoritative part.
