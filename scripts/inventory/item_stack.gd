class_name ItemStack
extends RefCounted

## The copy of an item the player owns. Per-copy state belongs here, never on the shared Item.

var item: Item
var count := 1


func _init(stack_item: Item, stack_count := 1) -> void:
	item = stack_item
	count = stack_count


func get_effects() -> Array[Effect]:
	return item.effects


## The stack as save data: the shared item's resource path plus its count. The path is the
## item's identity; the per-copy state stays in the stack and the shared .tres stays unchanged.
func to_save() -> Array:
	return [item.resource_path, count]


## Recreates a stack from `to_save()`, or null when the item file no longer exists.
static func from_save(data: Array) -> ItemStack:
	var path: String = data[0]
	if typeof(path) != TYPE_STRING or not path.begins_with("res://") or not ResourceLoader.exists(path):
		return null
	var loaded := load(path)
	var loaded_item := loaded as Item
	if not loaded_item:
		return null
	return ItemStack.new(loaded_item, int(data[1]))
