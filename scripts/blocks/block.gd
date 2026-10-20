class_name Block
extends Resource

## Every block type. The enum value is the block's stable id, and also its column in the
## map's tile atlas, so existing tiles depend on it. Append new kinds at the end and never
## reorder, or older worlds would map their tiles to the wrong blocks.
enum Tile { DIRT, GRASS, STONE, BEDROCK }

@export var tile := Tile.DIRT
@export var display_name := ""
## Damage needed to break the block.
@export var durability := 10.0
## Can't be damaged at all: the bedrock floor under the world.
@export var indestructible := false
## The whole tile is painted this color. Sprites will come later.
@export var fill_color := Color.WHITE


func paint(image: Image, origin: Vector2i, size: int) -> void:
	image.fill_rect(Rect2i(origin, Vector2i(size, size)), fill_color)