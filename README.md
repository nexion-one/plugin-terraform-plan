# Terraform Plan

Nexion plugin that makes `terraform plan` / `tofu plan` output readable at a glance.

## How it works

1. **Toolbar → TF Plan** (or *Cmd+Shift+P → Terraform: Run Plan (visual)*) runs
   `terraform plan -out=<planFile>` in a floating window (bypassing the 30s
   `process.spawn` timeout).
2. The plugin **auto-detects** plan completion (via a `.done` sentinel file)
   and, with no user action, runs:
   - `terraform show -json <planFile>` → parses the state changes.
   - `terraform graph -type=plan -plan=<planFile>` → extracts dependency
     edges between resources.
3. Output is rendered in:
   - The **"TF Plan" sidebar panel**, grouped by module (hierarchy shown as
     `module.a › module.b`), with a per-module action breakdown and the
     number of changed attributes per resource.
   - A **floating dialog** with an interactive Excalidraw canvas
     (`nexion.canvas.showDialog`): action-colored cards, width that adapts to
     content, and **dependency arrows** between resources from
     `terraform graph`. The scene is editable — *Save* persists edits to the
     `.excalidraw` file and the next reopen picks them back up. Automatic
     fallback to a canvas tab on hosts without `canvas.showDialog`.

No success/error toast at the end of the task: the sidebar panel is the
single source of truth for status, errors, and detail.

## Requirements

- `terraform` **or** `tofu` in `PATH`.
- Plan is executed at the root of the open Nexion project (the plan file is
  resolved relative to the project root).

## Settings

| Key | Default | Description |
|---|---|---|
| `binary` | `auto` | `auto` (tofu → terraform), `terraform`, `tofu`. Ignored when `planCommand` is set. |
| `planFile` | `.nexion.tfplan` | Plan file name (relative to project root). |
| `extraArgs` | `` | Extra args (e.g. `-var-file=prod.tfvars`). Ignored when `planCommand` is set. |
| `planCommand` | `` | **Custom shell command** that produces the plan file. Use `${PLAN_FILE}` as placeholder. Examples: `terragrunt run-all plan -out=${PLAN_FILE}`, `make plan PLAN_OUT=${PLAN_FILE}`, `AWS_PROFILE=prod terraform plan -out=${PLAN_FILE} -var-file=prod.tfvars`. |
| `showCommand` | `` | Custom shell command that emits the plan JSON to stdout (default: `<binary> show -json ${PLAN_FILE}`). Useful for wrappers like Terragrunt. |
| `promptBeforeRun` | `false` | If `true`, *Run Plan (visual)* always opens a pre-filled dialog so you can tweak the command per-run. |
| `openCanvas` | `true` | If `true`, after the analysis the architecture canvas opens automatically. |
| `canvasFile` | `.nexion.tfplan.excalidraw` | File where the Excalidraw scene is saved (relative to project root). |
| `canvasMode` | `dialog` | `dialog` (floating, preferred), `tab` (canvas tab), `auto` (dialog if available, tab fallback). |
| `canvasTheme` | `dark` | Canvas dialog theme: `dark` or `light`. |

## Available commands

- **Terraform: Run Plan (visual)** — full pipeline: plan → analyze → canvas.
- **Terraform: Run Plan (custom command)…** — same, with a pre-filled dialog to tweak the command on the fly (useful for `-target=`, extra var-files, env vars).
- **Terraform: Analyze Last Plan File** — parses an existing plan without rerunning it.
- **Terraform: Show Last Plan Details** — shows the extended detail in the sidebar (attribute-level diff for update/replace).
- **Terraform: Show Architecture Canvas** — reopens the canvas with the diagram of the last analyzed plan.

## Known limitations

- Parsing relies on `terraform show -json`: stable format, no dependency on
  colored/localized output.
- `show -json` runs through `process.spawn` with a 30s timeout — enough for
  the vast majority of plans (most of the time is spent in `plan`, not in
  `show`).
- The canvas tab fallback is opened via the `nexion` CLI (needs to be in
  `PATH`). If it's not available, the `.excalidraw` file is still written and
  you can open it manually with
  `nexion tab new --kind canvas --path <root> --file <file>`.
- Dependency edges are extracted from `terraform graph -type=plan`; they are
  drawn only between resources that are both present in the scene (to avoid
  arrows leading to providers/vars/locals that aren't shown) and capped at
  250 to keep the canvas readable.
- The floating dialog requires `nexion.canvas.showDialog` (permission
  `canvas.dialog`). On older hosts the plugin automatically falls back to
  opening a canvas tab.
