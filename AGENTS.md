# AGENTS.md

Minimal Godot 4.7 project that currently displays a centered “Hello, world!”
message. It uses GDScript where needed, the GL Compatibility renderer, and
supports browser export. Main scene: `res://scenes/main.tscn` (set in
`project.godot`).

## Commands (Makefile)

| Command              | What it does                                                              |
| -------------------- | ------------------------------------------------------------------------- |
| `make install-godot` | Download self-contained Godot 4.7.2 and Web export templates into `.bin/` |
| `make build`         | Headless Web export into `build/web/`                                     |
| `make run`           | Build, then serve `build/web/` at http://localhost:8000                   |
| `make play`          | Run locally with `godot-4 --path .`                                       |
| `make clean`         | Remove `build/`                                                           |

The project-local Godot binary is `.bin/godot`. `make build` requires it and the
matching Web export templates; run `make install-godot` if either is missing.
The GitHub Pages workflow builds and deploys the Web export on pushes to `main`.

## Project structure

- `project.godot` — project settings, main scene, and GL Compatibility renderer
  configuration.
- `scenes/main.tscn` — root `Control`, full-window `CenterContainer`, and Hello
  World `Label`.
- `export_presets.cfg` — Web export preset.
- `Makefile` — install, build, serve, play, and clean commands.
- `.github/workflows/pages.yml` — GitHub Pages build and deployment.

This is intentionally a clean starter, not the former sandbox game. There are
currently no gameplay scripts, autoloads, input actions, or game data resources.
Keep additions focused on the requested project direction and remove obsolete
references when replacing or renaming scenes and assets.

## Browser compatibility

- Keep the Compatibility renderer enabled for the Web target.
- Verify Web exports with `make build`; use `make run` to test the exported
  files locally.
- Keep Godot tooling self-contained in `.bin/`; do not commit `.godot/` or
  generated `build/` output.

## Conventions

- GDScript identifiers use `snake_case`; use `class_name` only when a globally
  registered script class is genuinely needed.
- Prefer simple, responsive Control/container layouts over fixed-position UI
  where practical.
- Avoid introducing dependencies or project systems without a concrete need.
