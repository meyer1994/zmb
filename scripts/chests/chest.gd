class_name Chest
extends Sprite2D

## Where in the world a chest is, which decides its loot table.
enum Band { SURFACE, CAVE, ISLAND }

## No sprites yet: the chest is a colored rectangle, like blocks and items.
const CLOSED_COLOR := Color(0.55, 0.35, 0.18)
const OPEN_COLOR := Color(0.8, 0.62, 0.3)
## The chest's footprint; it used to be a 16x12 sprite.
const SIZE := Vector2(16, 12)

var cell: Vector2i
var band: Band
var is_open := false:
	set(value):
		is_open = value
		modulate = OPEN_COLOR if value else CLOSED_COLOR


## The chest's origin is the bottom middle of its rectangle, so it sits on the cell's floor.
func _init(chest_cell: Vector2i, chest_band: Band) -> void:
	cell = chest_cell
	band = chest_band
	texture = _swatch_texture()
	scale = SIZE
	centered = false
	offset = Vector2(-SIZE.x / 2.0, -SIZE.y)
	is_open = false


static func _swatch_texture() -> ImageTexture:
	var image := Image.create(1, 1, false, Image.FORMAT_RGBA8)
	image.fill(Color.WHITE)
	return ImageTexture.create_from_image(image)