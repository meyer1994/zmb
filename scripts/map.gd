class_name Map
extends TileMapLayer

signal chunk_loaded(chunk: Vector2i)
signal chunk_unloaded(chunk: Vector2i)

const CELL_SIZE := 16
const SOURCE_ID := 0

const CHUNK_SIZE := 32
const LOAD_RADIUS := Vector2i(3, 2)
const UNLOAD_RADIUS := LOAD_RADIUS + Vector2i.ONE
const CHUNKS_PER_FRAME := 2

## The world is a fixed-height column of these many blocks; its width is virtual, streamed
## forever around the player. Rows [0, WORLD_HEIGHT_BLOCKS) are the world; above is sky and
## below the bedrock bed is out-of-bounds.
const WORLD_HEIGHT_BLOCKS := 2048
## The noise surface hovers around this row, leaving room for sky/islands above and caves below.
const SURFACE_BASE_ROW := 512
## The bottom few rows are a sealed, unbreakable bedrock bed.
const BEDROCK_ROW := WORLD_HEIGHT_BLOCKS - 3

const SURFACE_AMPLITUDE_ROWS := 12.0
const SURFACE_FREQUENCY := 0.02
const CAVE_MIN_DEPTH := 8
const CAVE_FREQUENCY := 0.04
const CAVE_THRESHOLD := 0.3
const ISLAND_MIN_HEIGHT := 25
const ISLAND_FREQUENCY := 0.03
const ISLAND_SQUASH := 3.0
const ISLAND_THRESHOLD := 0.5
const STONE_DEPTH := 14
const STONE_WOBBLE_ROWS := 4.0

var _surface_noise := FastNoiseLite.new()
var _cave_noise := FastNoiseLite.new()
var _island_noise := FastNoiseLite.new()
var _loaded := {}
## Player changes that override the generator, kept while their chunk is unloaded.
## Maps a cell to its Block, or null for a removed block.
var _edits := {}
## Damage taken so far by blocks that haven't broken yet.
var _damage := {}
var _cracks := Node2D.new()
## Cells that can't be damaged, such as the blocks chests stand on. Owned by the map;
## other systems protect and unprotect through the methods, never the dict directly.
var _protected := {}


func _ready() -> void:
	tile_set = _build_tile_set()
	_cracks.draw.connect(_draw_cracks)
	add_child(_cracks)


func generate(world_seed: int) -> void:
	_setup_noise(_surface_noise, world_seed, SURFACE_FREQUENCY, 3)
	_setup_noise(_cave_noise, world_seed + 1, CAVE_FREQUENCY, 2)
	_setup_noise(_island_noise, world_seed + 2, ISLAND_FREQUENCY, 2)
	clear()
	_loaded.clear()
	_edits.clear()
	_damage.clear()
	_protected.clear()
	_cracks.queue_redraw()


## Loads the chunks around a point and unloads the far ones.
## Loading is spread across frames unless `immediate` is set.
func stream_around(world_point: Vector2, immediate := false) -> void:
	var center := _chunk_at(world_point)
	for chunk: Vector2i in _loaded.keys():
		var offset := (chunk - center).abs()
		if offset.x > UNLOAD_RADIUS.x or offset.y > UNLOAD_RADIUS.y:
			_unload_chunk(chunk)

	var missing: Array[Vector2i] = []
	for x in range(-LOAD_RADIUS.x, LOAD_RADIUS.x + 1):
		for y in range(-LOAD_RADIUS.y, LOAD_RADIUS.y + 1):
			var chunk := center + Vector2i(x, y)
			if not _loaded.has(chunk):
				missing.append(chunk)
	if missing.is_empty():
		return
	missing.sort_custom(func(a: Vector2i, b: Vector2i) -> bool:
		return (a - center).length_squared() < (b - center).length_squared())
	var budget := missing.size() if immediate else CHUNKS_PER_FRAME
	for chunk in missing.slice(0, budget):
		_load_chunk(chunk)


func loaded_chunk_count() -> int:
	return _loaded.size()


func surface_row(column: int) -> int:
	return SURFACE_BASE_ROW + roundi(_surface_noise.get_noise_1d(column) * SURFACE_AMPLITUDE_ROWS)


## Generated block for a cell, ignoring player edits. Null means empty.
func generated_block_at(cell: Vector2i) -> Block:
	var surface := surface_row(cell.x)
	var solid := _is_solid(cell.x, cell.y, surface)
	var solid_above := _is_solid(cell.x, cell.y - 1, surface)
	return _pick_block(solid, solid_above, cell.y, surface, _stone_row(cell.x, surface))


## Block currently placed in a loaded cell. Null means empty.
func get_block(cell: Vector2i) -> Block:
	if get_cell_source_id(cell) == -1:
		return null
	return Blocks.by_tile(get_cell_atlas_coords(cell).x)


## Places a block, or removes it when `block` is null. Survives chunk reloads.
func set_block(cell: Vector2i, block: Block) -> void:
	_place(cell, block)
	_edits[cell] = block
	if _damage.erase(cell):
		_cracks.queue_redraw()


## Damages the block in a cell and breaks it once the damage reaches its durability.
func damage_block(cell: Vector2i, amount: float) -> void:
	var block := get_block(cell)
	if not block or block.indestructible or is_protected(cell):
		return
	var total: float = _damage.get(cell, 0.0) + amount
	if total >= block.durability:
		set_block(cell, null)
	else:
		_damage[cell] = total
		_cracks.queue_redraw()


## Global position of the top edge of the surface cell in the column.
func get_surface_position(column: int) -> Vector2:
	var cell := Vector2i(column, surface_row(column))
	return to_global(map_to_local(cell) - Vector2(0, CELL_SIZE / 2.0))


func is_protected(cell: Vector2i) -> bool:
	return _protected.has(cell)


func protect_cell(cell: Vector2i) -> void:
	_protected[cell] = true


func unprotect_cell(cell: Vector2i) -> void:
	_protected.erase(cell)


## Damages the block at the point, plus every block whose center is within the splash radius.
func damage_area(world_point: Vector2, splash_radius: float, amount: float) -> void:
	var center := local_to_map(to_local(world_point))
	damage_block(center, amount)
	var reach := ceili(splash_radius / CELL_SIZE)
	for x in range(center.x - reach, center.x + reach + 1):
		for y in range(center.y - reach, center.y + reach + 1):
			var cell := Vector2i(x, y)
			if cell != center and to_global(map_to_local(cell)).distance_to(world_point) <= splash_radius:
				damage_block(cell, amount)


## Snapshot of every player change, for saving. Removed cells carry tile -1. The generated
## terrain itself is never saved: it comes back from the world seed alone.
## Snapshot of every player change, for saving. Removed cells carry tile -1, cell coords are
## stored interleaved as (x, y) pairs. The generated terrain itself is never saved: it comes
## back from the world seed alone.
func serialize_edits() -> Dictionary:
	var cells := PackedInt32Array()
	var tiles := PackedInt32Array()
	for cell: Vector2i in _edits:
		var block: Block = _edits[cell]
		cells.append(cell.x)
		cells.append(cell.y)
		tiles.append(int(block.tile) if block else -1)
	return {"cells": cells, "tiles": tiles}


## Snapshot of the damage taken by blocks that haven't broken, for saving.
func serialize_damage() -> Dictionary:
	var cells := PackedInt32Array()
	var amounts := PackedFloat32Array()
	for cell: Vector2i in _damage:
		cells.append(cell.x)
		cells.append(cell.y)
		amounts.append(_damage[cell])
	return {"cells": cells, "amounts": amounts}


## Clears current edits and reinstates the saved ones, so unloaded chunks rebuild them later.
func restore_edits(data: Dictionary) -> void:
	_edits.clear()
	var cells: PackedInt32Array = data.get("cells", PackedInt32Array())
	var tiles: PackedInt32Array = data.get("tiles", PackedInt32Array())
	for i in mini(cells.size() / 2, tiles.size()):
		_edits[Vector2i(cells[i * 2], cells[i * 2 + 1])] = Blocks.by_tile(tiles[i]) if tiles[i] >= 0 else null


## Clears current damage and reinstates the saved cracks.
func restore_damage(data: Dictionary) -> void:
	_damage.clear()
	var cells: PackedInt32Array = data.get("cells", PackedInt32Array())
	var amounts: PackedFloat32Array = data.get("amounts", PackedFloat32Array())
	for i in mini(cells.size() / 2, amounts.size()):
		_damage[Vector2i(cells[i * 2], cells[i * 2 + 1])] = amounts[i]
	_cracks.queue_redraw()


func _draw_cracks() -> void:
	var size := Vector2(CELL_SIZE, CELL_SIZE)
	for cell: Vector2i in _damage:
		var block := get_block(cell)
		if not block:
			continue
		var ratio: float = _damage[cell] / block.durability
		_cracks.draw_rect(Rect2(map_to_local(cell) - size / 2, size), Color(0, 0, 0, 0.15 + 0.5 * ratio))


func _place(cell: Vector2i, block: Block) -> void:
	if block:
		# The tile id is the block's atlas column.
		set_cell(cell, SOURCE_ID, Vector2i(int(block.tile), 0))
	else:
		erase_cell(cell)


func _chunk_at(world_point: Vector2) -> Vector2i:
	var chunk_pixels := float(CHUNK_SIZE * CELL_SIZE)
	var local := to_local(world_point)
	return Vector2i(floori(local.x / chunk_pixels), floori(local.y / chunk_pixels))


func _load_chunk(chunk: Vector2i) -> void:
	var origin := chunk * CHUNK_SIZE
	for x in range(origin.x, origin.x + CHUNK_SIZE):
		var surface := surface_row(x)
		var stone_row := _stone_row(x, surface)
		var solid_above := _is_solid(x, origin.y - 1, surface)
		for y in range(origin.y, origin.y + CHUNK_SIZE):
			var cell := Vector2i(x, y)
			var solid := _is_solid(x, y, surface)
			var block: Block = _edits[cell] if _edits.has(cell) \
					else _pick_block(solid, solid_above, y, surface, stone_row)
			if block:
				_place(cell, block)
			solid_above = solid
	_loaded[chunk] = true
	if not _damage.is_empty():
		_cracks.queue_redraw()
	chunk_loaded.emit(chunk)


func _unload_chunk(chunk: Vector2i) -> void:
	var origin := chunk * CHUNK_SIZE
	for x in range(origin.x, origin.x + CHUNK_SIZE):
		for y in range(origin.y, origin.y + CHUNK_SIZE):
			erase_cell(Vector2i(x, y))
	_loaded.erase(chunk)
	if not _damage.is_empty():
		_cracks.queue_redraw()
	chunk_unloaded.emit(chunk)


func _is_solid(x: int, y: int, surface: int) -> bool:
	if y < 0 or y >= WORLD_HEIGHT_BLOCKS:
		return false
	if y >= BEDROCK_ROW:
		return true
	if y >= surface:
		return y < surface + CAVE_MIN_DEPTH or _cave_noise.get_noise_2d(x, y) < CAVE_THRESHOLD
	if y <= surface - ISLAND_MIN_HEIGHT:
		return _island_noise.get_noise_2d(x, y * ISLAND_SQUASH) > ISLAND_THRESHOLD
	return false


func _stone_row(x: int, surface: int) -> int:
	return surface + STONE_DEPTH + roundi(_cave_noise.get_noise_1d(x) * STONE_WOBBLE_ROWS)


func _pick_block(solid: bool, solid_above: bool, y: int, surface: int, stone_row: int) -> Block:
	if not solid:
		return null
	if y >= BEDROCK_ROW:
		return Blocks.BEDROCK
	if y <= surface and not solid_above:
		return Blocks.GRASS
	if y >= stone_row:
		return Blocks.STONE
	return Blocks.DIRT


func _setup_noise(noise: FastNoiseLite, noise_seed: int, frequency: float, octaves: int) -> void:
	noise.seed = noise_seed
	noise.frequency = frequency
	noise.fractal_octaves = octaves


func _build_tile_set() -> TileSet:
	# One atlas column per block, at the column of its tile id (see `Blocks`).
	var blocks := Blocks.all()
	var image := Image.create_empty(CELL_SIZE * blocks.size(), CELL_SIZE, false, Image.FORMAT_RGBA8)
	for block in blocks:
		block.paint(image, Vector2i(int(block.tile) * CELL_SIZE, 0), CELL_SIZE)

	var source := TileSetAtlasSource.new()
	source.texture = ImageTexture.create_from_image(image)
	source.texture_region_size = Vector2i(CELL_SIZE, CELL_SIZE)

	var tiles := TileSet.new()
	tiles.tile_size = Vector2i(CELL_SIZE, CELL_SIZE)
	tiles.add_physics_layer()
	# The source must belong to the TileSet before its tiles can hold physics data.
	tiles.add_source(source, SOURCE_ID)

	var half := CELL_SIZE / 2.0
	var square := PackedVector2Array([
		Vector2(-half, -half), Vector2(half, -half), Vector2(half, half), Vector2(-half, half),
	])
	for block in blocks:
		var atlas_pos := Vector2i(int(block.tile), 0)
		source.create_tile(atlas_pos)
		var data := source.get_tile_data(atlas_pos, 0)
		data.add_collision_polygon(0)
		data.set_collision_polygon_points(0, 0, square)
	return tiles
