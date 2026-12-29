# Pull datasets

`orbit pull` downloads a dataset by name, at a pinned version, onto the daemon's machine and
registers it as a named dataset. You do not need to know where each benchmark publishes its data;
Orbit keeps the mapping. Orbit does not host or redistribute datasets: every download comes from
the original publisher (Hugging Face Hub, GitHub, the publisher's own storage).

```bash
orbit data search                        # every dataset with its versions (* marks the default)
orbit data search swe bench              # all words must match
orbit data info swe-bench-verified       # versions, sources, license, pull commands
orbit pull swe-bench-verified            # default version into <data>/datasets/<id>/<version>
orbit pull swebench                      # Verified test Parquet and the matching harness source
orbit pull terminal-bench-4@4.1.1 --harbor-python /opt/harbor-venv/bin/python
orbit pull swe-bench-verified@2026-08-16 --to /data/swe-verified-new
orbit pull longmemeval --include longmemeval_oracle.json   # only some Hugging Face files
orbit pull swe-bench-lite --plan         # sources, destination and next steps; downloads nothing
orbit data ls                            # pulled and manual datasets, with versions
```

`orbit pull` starts an ordinary process Run (logs, cancellation, restart recovery) and follows its
log. Ctrl-C stops following, not the pull; use `orbit logs <run> -f`, `orbit cancel <run>` or
`orbit data pull-status <run>`. `--detach` returns right away. When the Run has succeeded and its
cleanup is confirmed, the daemon registers the dataset and prints the next steps, for example
the file to point an adapter at or the `orbit bench prepare` command that uses the download.

## What a version means

The catalog has two kinds of entries:

- **Curated** entries cover data that adapters read but do not download themselves (SWE-bench
  Verified/Lite, LegalBench, MMAU test-mini, LongMemEval, HealthBench, LawBench, FinanceBench,
  AgentDojo). Each version pins every source to a commit or SHA-256. Several have more than one
  version; a note says when Orbit's adapter does not accept one (for example the newer SWE-bench
  Verified release).
- **Recipe** entries mirror each benchmark family's preparation sources (`orbit bench resources`),
  at the revision the recipe pins. Two upstream recipes track a moving branch; their version is
  `unpinned` and the pulled commit is recorded.

For Terminal-Bench 4.1.1, use the official Harbor interpreter on the daemon host or set
`ORBIT_HARBOR_PYTHON` on the daemon. Orbit checks Hub revision 6, its configuration and each
task digest. The previous Git snapshot is available as `terminal-bench-4@452bf30` for
historical comparisons. Keep its registration separate. See [preparation and image checks](benchmark-resources.md#harbor-task-registrations).

Orbit resolves a single Hugging Face commit and checks the file listing before downloading.
Each file must match the Hub's SHA-256 (LFS files) or Git blob ID. A confirmed mismatch
invalidates the partial file. If the transfer stops early or the disk becomes unreadable,
restore the original directory and run the same command to resume.

The registered dataset records its version and, per source, the URL, the requested revision, the
commit it resolved to, the path, and the file count and size. `orbit bench export-config` uses
this record to report which dataset version an evaluation read ([experiment config](experiment-config.md)).

## Where files go

Without `--to`, data goes to `<data>/datasets/<id>/<version>` (see `orbit config`). For a
single repository, this directory contains its tree. A direct file keeps its original
filename inside the directory. Multiple sources each get a subdirectory named by their
ID in `orbit data info`.

Choose a new or empty directory on the daemon's machine, outside the Orbit installation,
source checkout and managed state. A pull and a benchmark preparation cannot write to
the same destination at once. Wait for the active Run or cancel it and wait for cleanup.
Orbit checks previously registered files again when you repeat a pull.

The local dataset name is the catalog ID for the default version and `<id>-<version>` for others;
`--name` overrides it. A name that already points elsewhere is refused, not replaced.
Mount it in a Run with `orbit run -d <name>` (`/data/<name>`, read-only).

## Pull a source directly

Sources outside the catalog use the same downloader and record:

```bash
orbit pull hf:princeton-nlp/SWE-bench_Verified@c104f840cc67f8b6eec6f759ebc8b2693d585d4a
orbit pull hf:models/org/model-name --include "*.safetensors" --include "*.json"
orbit pull https://github.com/openai/human-eval@312c5e5532f0e0470bf47f77a6243e02a61da530
orbit pull https://example.org/data/test.jsonl --sha256 <hex>
```

`hf:` defaults to datasets. Use `hf:models/` or `hf:spaces/` for others. `--include` selects only
Hugging Face files. For a catalog entry with several sources, other resources still download
in full. Without `@revision`, Orbit follows `main` (or Git `HEAD`) and records the resolved commit.

Git pulls accept a branch, tag or complete commit ID. Reusing a download checks its origin,
local revision and tracked files without fetching a newer branch tip. To pull a newer revision,
choose a fresh destination and dataset name. Pin a commit ID for repeatable downloads.

Use `--sha256` only with a direct file URL. An `@` in a filename such as `labels@2x.json`
is part of the URL. Without a supplied checksum, Orbit records the SHA-256
it observed and keeps interrupted downloads separate by URL. An existing file with the
same name needs a matching source record or a trusted checksum supplied with `--sha256`.
To keep a second copy, choose a different `--to` directory and `--name`.

## Mirrors, proxies and gated datasets

```bash
orbit pull swe-bench-lite --hf-endpoint https://hf-mirror.com
orbit pull swe-bench-lite --proxy "$HTTPS_PROXY"
orbit pull hle --accept-terms --token-env HF_TOKEN
```

`--hf-endpoint` (or `HF_ENDPOINT` in the daemon's environment) selects a Hugging Face mirror.
`--proxy` applies to this pull only; the daemon's own proxy variables also reach the Run.
Gated datasets require accepting the publisher's terms on their site first; `--accept-terms`
confirms that, and `--token-env` names a daemon environment variable holding your token. The
token is never stored or passed on a command line.

## Use with benchmark preparation

`orbit bench prepare <family>` reuses a pulled copy of any recipe source with the same URL, pin
and file selection instead of downloading it again; its plan shows `Reuse <source> from pulled
dataset <name>`. An explicit `--reuse` still wins. See [Prepare benchmark resources](benchmark-resources.md).

The same operations are available over HTTP: `GET /api/v1/datasets/catalog`,
`POST /api/v1/datasets/pull/plan` and `POST /api/v1/datasets/pull` with `{"ref": "...", ...}`,
and `GET /api/v1/datasets/pulls/<run>`.
