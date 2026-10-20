class_name Blocks
extends RefCounted

## Every block type. `BY_TILE` maps each block's stable tile id to its resource; the id is
## also its column in the map's atlas, so existing tiles depend on it. Append new kinds at the
## end and never reorder, or older worlds would map their tiles to the wrong blocks.

const DIRT := preload("res://blocks/dirt.tres")
const GRASS := preload("res://blocks/grass.tres")
const STONE := preload("res://blocks/stone.tres")
const BEDROCK := preload("res://blocks/bedrock.tres")

const BY_TILE := {
	Block.Tile.DIRT: DIRT,
	Block.Tile.GRASS: GRASS,
	Block.Tile.STONE: STONE,
	Block.Tile.BEDROCK: BEDROCK,
}


## The block with this tile id, or null for an unknown id.
static func by_tile(tile: int) -> Block:
	return BY_TILE.get(tile)


## Every block, in tile-id order, used to paint the map's tile atlas.
static func all() -> Array[Block]:
	var tiles := BY_TILE.keys()
	tiles.sort()
	var result: Array[Block] = []
	for tile: int in tiles:
		result.append(BY_TILE[tile])
	return result
