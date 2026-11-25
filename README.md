# trr

A minimal Godot 4.7 project that displays **Hello, world!** in a centered label. The project uses the GL Compatibility renderer and is configured for browser export.

## Run locally

To run the project in the Godot editor, open this directory as a project and press **F6** or **F5**. Alternatively, if `godot-4` is installed and available on your `PATH`:

```sh
make play
```

## Build and run in a browser

The project includes a Web export preset. Install the self-contained Godot binary and matching export templates if needed, then build and serve the export:

```sh
make install-godot  # one-time setup
make build
make run
```

Open http://localhost:8000. `make run` builds first, then serves `build/web/` locally. The GitHub Pages workflow also builds and deploys the Web export when changes are pushed to `main`.

Other useful commands:

```sh
make clean   # remove generated build output
```

Godot and its export templates are kept under `.bin/`. Generated `.godot/` and `build/` files should not be committed.

## Project files

- `project.godot` — project settings and main-scene configuration.
- `scenes/main.tscn` — full-window UI with the centered Hello World label.
- `export_presets.cfg` — browser export configuration.
- `Makefile` — local install, build, serve, run, and clean commands.
