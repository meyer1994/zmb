extends Node2D

const SPAWN_HEIGHT := 32.0
## Where the save lives. The world itself is never saved: only the seed and the deltas on top
## of it (dug/damaged blocks, opened chests, the player), so a save is tiny even after hours.
const SAVE_PATH := "user://trr_save.dat"
const SAVE_VERSION := 1

## Leave at 0 to pick a random seed on every reset.
@export var fixed_seed := 0

@onready var map: Map = $Map
@onready var player: Player = $Player
@onready var chests: Chests = $Chests
@onready var info_label: Label = $UI/InfoLabel
var world_seed := 0


func _ready() -> void:
	regenerate()


func _physics_process(_delta: float) -> void:
	map.stream_around(player.global_position)


func _process(_delta: float) -> void:
	var position_px := Vector2i(player.global_position.round())
	var cell := map.local_to_map(map.to_local(player.global_position))
	info_label.text = "FPS: %d\nSeed: %d\nPosition: %d, %d\nTile: %d, %d" % [
		Engine.get_frames_per_second(), world_seed, position_px.x, position_px.y, cell.x, cell.y,
	]


func regenerate() -> void:
	world_seed = fixed_seed if fixed_seed != 0 else randi()
	chests.reset(world_seed)
	map.generate(world_seed)
	player.spawn_position = map.get_surface_position(0) - Vector2(0, SPAWN_HEIGHT)
	map.stream_around(player.spawn_position, true)
	player.respawn()


func save_game() -> void:
	var data := {
		"version": SAVE_VERSION,
		"seed": world_seed,
		"map": {
			"edits": map.serialize_edits(),
			"damage": map.serialize_damage(),
		},
		"chests": chests.serialize_contents(),
		"player": player.serialize_state(),
	}
	var file := FileAccess.open_compressed(SAVE_PATH, FileAccess.WRITE, FileAccess.COMPRESSION_FASTLZ)
	if not file:
		push_error("Can't write save at %s" % SAVE_PATH)
		return
	file.store_var(data)
	file.close()
	print("World saved to %s" % SAVE_PATH)


func load_game() -> void:
	if not FileAccess.file_exists(SAVE_PATH):
		return
	var file := FileAccess.open_compressed(SAVE_PATH, FileAccess.READ)
	if not file:
		return
	var data: Variant = file.get_var()
	file.close()
	if not data is Dictionary:
		return
	if int(data.get("version", 1)) > SAVE_VERSION:
		push_warning("Save is from a newer version and was ignored")
		return

	world_seed = int(data.get("seed", randi()))
	_restore_world(data.get("map", {}), data.get("chests", {}))
	player.respawn()
	player.restore_state(data.get("player", {}))
	# Rebuild the chunks around the restored player so chests re-place on their saved cells.
	map.stream_around(player.global_position, true)
	print("World loaded from %s" % SAVE_PATH)


## Regenerates terrain from the saved seed, then replays the saved edits, cracks and chests.
func _restore_world(map_data: Dictionary, chest_data: Dictionary) -> void:
	chests.reset(world_seed)
	map.generate(world_seed)
	map.restore_edits(map_data.get("edits", {}))
	map.restore_damage(map_data.get("damage", {}))
	chests.restore_contents(chest_data)
