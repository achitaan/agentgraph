# Recipes: scoped procedures the user approves

A recipe is a short procedure that worked before. An agent may load it when the work in front of it matches the
recipe's scope. It is not a rule for every task. Recipes live in the project, one plain-text card each, and
an agent may use one only after the user approves it. Code: `agentgraph/recipes.py`. Command: `agentgraph recipe ...`.

Why this shape: curated, focused procedures help agents, while procedures agents write for themselves without review
do not help on average (SkillsBench). A recipe is surfaced, loaded and followed in three separate steps, and each step
can fail on its own, so each is counted on its own (Lin et al.). Small, itemised entries that are kept up to date
beat one growing block of advice (ACE, Evo-Harness).

## Where they live

`.opencode/recipes/` in the project: the nearest folder from the current one, up to but not including your home
folder, that has an `.opencode` folder. If none has one, or the current folder is outside your home folder, the
current folder is used. `--dir PATH` names another folder.

- `<id>.md`: one card per recipe.
- `INDEX.md`: generated, one line per recipe (`- id [status] t:tags r:roles p:presets: title`). It is rewritten on
  every write. An agent scans this file and loads only the card it needs.
- `usage.jsonl`: an append-only log of every counted use.
- `.lock`: taken for every write.

Every write goes to a temporary file, is fsynced, and is renamed into place. The folder, a card, the index, the log
and the lock are refused if they are symlinks. A recipe id is a slug (`^[a-z0-9][a-z0-9-]{1,63}$`), so an id cannot
point outside the folder.

## The card

A Markdown file with a JSON frontmatter block between `---` lines. JSON is valid YAML, so no YAML library is needed.
The frontmatter holds the bookkeeping:

- `id`, `status`
- `applicability`: `{"roles", "presets", "tags"}`. At least one tag or role is required, because a recipe that
  applies everywhere is not scoped.
- `evidence_ids` and `counterevidence_ids`: the task, run, feedback or case ids for and against the recipe.
- `model_fingerprint`: the models the recipe was approved with.
- `created`, `updated`, `approved_at`: Unix seconds.
- `usage`: `{"surfaced", "loaded", "followed", "helped", "hurt"}`.
- `superseded_by`, and `history`: each status change, with its time and a note.

The body holds the text you read and may edit by hand: the `# title`, then the sections `## Prerequisites` (a list),
`## Steps` (a numbered list), `## Check` (the exact command or criterion), `## Stop condition` (when to stop and
escalate instead of looping) and `## Counterexample (do not use when)`. Check, stop condition, counterexample and at
least one step are required. If a card no longer validates after a hand edit (an unknown section, an id that does
not match the file name, `active` without `approved_at`), it is reported as unreadable. It is never guessed at.

## The user approves, then it can be matched

Statuses: `draft`, `active`, `needs_recheck`, `superseded`, `retired`.

- `recipe add ...` writes a `draft`. `--approve` writes it as `active`; use it only on the user's explicit approval.
- `recipe approve ID [--model-fingerprint FP]` moves a `draft` or `needs_recheck` recipe to `active`. It sets
  `approved_at` and stores the current model fingerprint. A recipe needs at least one evidence id to be approved.
- `recipe match [--role R] [--preset P] [--tags T1,T2] [--limit N] [--record-surfaced]` returns `active` recipes only.
  A role, preset or tag is required. A recipe matches when every dimension named by both the query and the recipe
  agrees (the role is one of its roles, the preset one of its presets, at least one tag in common), and at least one
  dimension matched. Results are ranked by score (role 2, preset 1, 2 for each shared tag), then by id. The default
  limit is 3.
- `recipe retire ID [--superseded-by OTHER] [--reason TEXT]` sets `retired`, or `superseded` by another recipe that
  must exist. The card and its history are kept.
- `recipe list [--status S]`, `recipe show ID`. Every command takes `--json`.

## Surfaced, loaded, followed

`recipe record-use ID --stage surfaced|loaded|followed [--outcome helped|hurt|neutral] [--note TEXT] [--ref ID]`
adds one to the stage's counter and, for `helped` or `hurt`, to that counter too. It also appends a row to
`usage.jsonl`. With `--ref` (the task or run id), a `helped` outcome adds the id to the evidence and a `hurt`
outcome adds it to the counterevidence. `match --record-surfaced` counts each recipe it returned as surfaced.
Many surfaced uses and few loaded ones means the scope or title is off. Many loaded uses and few followed ones means
the card is unclear. Followed uses that hurt are evidence for retiring the recipe.

## Model drift

A procedure that worked with one set of models may not work with the next. `recipe check-drift
[--model-fingerprint FP]` compares each `active` recipe's stored fingerprint with the current one. Each recipe that
differs is marked `needs_recheck`, which takes it out of `match` until someone approves it again. The command
returns the flagged ids. Without `--model-fingerprint`, the current fingerprint is the one `agentgraph.models`
computes from the models baseline (`PRESET:HASH`, the preset's name and a hash of its agent-to-model map). If there is
no baseline, the command asks for `--model-fingerprint`. Active recipes approved without a fingerprint are listed as
`unpinned` and stay active.

## Example

```sh
agentgraph recipe add --id fix-flaky-test --title "Fix a flaky test" --tags tests,flaky --roles implementer \
  --step "Run the test 5 times" --step "Seed the random generator" --check "python3 -m unittest tests.test_x" \
  --stop "still flaky after 3 attempts: escalate" --counterexample "it fails every time: a real bug" \
  --evidence task:t1/n2
agentgraph recipe approve fix-flaky-test          # the user's approval
agentgraph recipe match --role implementer --tags flaky --record-surfaced
agentgraph recipe record-use fix-flaky-test --stage followed --outcome helped --ref task:t9
```
