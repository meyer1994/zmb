# AGENTS.md

Terraria-like 2D sandbox game in **Godot 4.7** (GDScript, GL Compatibility renderer). Entry point: `res://scenes/main.tscn` (script: `scripts/world.gd`).

## Commands (Makefile)

| Command | What it does |
|---|---|
| `make install-godot` | Download self-contained Godot 4.7.2 + web export templates into `.bin/` |
| `make build` | Headless web export → `build/web/` |
| `make run` | `build` then serve `build/web/` at http://localhost:8000 |
| `make play` | Run locally with `godot-4 --path .` |
| `make clean` | `rm -rf build` |

Godot binary is `.bin/godot`; `make build` requires it (installed by the GitHub Pages workflow on push to `main`).

## Layout

- `scripts/` — all GDScript, grouped by domain:
  - `world.gd` — main scene: seed, streams map, player, chests, HUD info (FPS/seed/pos/tile)
- `map.gd`, `blocks/` — procedural world: noise terrain, tiles, chunk load signals. Block types are `Block` resources identified by the `Block.Tile` enum (append-only; the enum value is also the atlas column). Blocks are registered in `Blocks` (`Blocks.all()`/`by_tile()`).
  - `player.gd`, `projectile.gd`, `health.gd` — gameplay
  - `inventory/` (`item_container.gd`, `item_stack.gd`), `equipment.gd` — item storage
  - `items/` — `item.gd`, `weapon.gd` (weapons carry a `category` — `PISTOL`/`RIFLE`/`LAUNCHER`/`SNIPER` — and `pistol`/`rifle`/`launcher`/`sniper` are `.tres` data, no subclasses); `equipment/equippable.gd`
  - `chests/` — `chests.gd`, `chest.gd` (colored rectangle), `loot_table.gd`, `loot_entry.gd`: seeded, chunk-loaded chests
  - `effects/` — `effect.gd`, `effect_set.gd`, `stats.gd`: stat/damage system
  - `ui/` — `hotbar`, `item_slot`, `inventory_panel`, `equipment_panel`, `chest_panel`, `health_bar`
- `items/*.tres`, `equipment/*.tres` — Item Resources. Shared archetypes: treat `Item` as immutable at runtime (per-copy state lives on `ItemStack`). Weapons are plain `Weapon` resources with stats in the `.tres` — no per-weapon subclasses; subclass only for behavior.
- `blocks/*.tres` — block types (`display_name`, `durability`, `fill_color`, `indestructible` for bedrock); `loot/*.tres` — loot tables
- `scenes/main.tscn`, `scenes/projectile.tscn`
- `.github/workflows/pages.yml` — build + deploy to GitHub Pages on push to main

## Colored rectangles, no sprites yet

Every visual is a plain colored rectangle right now — blocks fill their tile with `fill_color`; items draw `icon_color`/`icon_size` as both the inventory swatch and the held-in-hand rectangle; the player body is `BODY_SIZE`/`BODY_COLOR` in `player.gd`; chests flip between `CLOSED_COLOR` and `OPEN_COLOR`. There are no texture files and no sprite generator. Sprites come later; the `Item`/`Block`/`Chest` color fields are the placeholders they replace.

## Core design (keep in mind when editing)

- **Effects**: duck-typed contracts (no interfaces) — a source has `get_effects() -> Array[Effect]`, a target has `base_stats() -> Dictionary`. Effects modify one `Stat` (`SPEED`, `DEFENSE`, `FIRE_RATE`, `DAMAGE`, `SPLASH_RADIUS`, `GRAVITY`) by `FLAT` or `PERCENT` on one target: `PLAYER`, `WORN` (per worn piece), `HELD` (held item + its shots). Sources and targets are orthogonal — any worn or held item can carry an effect aimed at any target (the iron chest plate buffs the held weapon's damage; the launcher slows the player while held).
- Final stat = `(base + flat) * (1 + percent)`. `EffectSet.resolve(target, base)` → `Stats`. Player rebuilds its `EffectSet` whenever inventory/equipment/held slot changes; equipment effects apply only while worn, other items' only while held.
- **World**: seed-deterministic. `Map` streams chunks around the player (noise → surface/caves/islands) over a fixed-height column of `WORLD_HEIGHT_BLOCKS` (2048) blocks with infinite virtual width: the noise surface hovers near `SURFACE_BASE_ROW` (512) with sky/islands above it, and the bottom 3 rows are an unbreakable `BEDROCK` bed (`Block.indestructible`). Chest placement and loot rolls are keyed off seed + chunk/cell with a run-stable integer mixer (`Chests._mixed_seed`) — never `hash()`, which carries a per-process salt — so the same seed gives the same world across runs. The block under a chest is damage-protected; dug blocks and opened-chest contents are remembered while chunks unload.
- **Save/Load**: `World.save_game()` writes `user://trr_save.dat` as a seed + delta-list — the seed regenerates untouched terrain; the deltas are dug/placed blocks (`Map._edits`), partial block damage (`Map._damage`), opened-chest contents (`Chests._contents`, by cell) and the player (position, health, inventory/equipment stacks as `[item_resource_path, count]`). No nodes or resources are ever saved; `ItemStack.to_save()`/`from_save()` round-trip stacks and tolerate removed items.
- Keep Godot tooling self-contained inside `.bin/`; don't commit `.godot/` or `build/`.

## Conventions

- GDScript: `snake_case` vars/functions, `@export` on resource fields, classes via `class_name`.