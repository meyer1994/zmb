class_name Item
extends Resource

## Archetype data shared by every copy of the item. Treat it as immutable at runtime:
## per-copy state (durability, modifiers, …) belongs on the ItemStack, never here, or a
## change would leak to every stack, chest and loot roll holding the same item.

@export var display_name := ""
## No sprites yet: every view is a solid rectangle of this color.
## The inventory swatch is this rectangle; the hand draws the same rectangle, aimed at the mouse.
@export var icon_color := Color.WHITE
@export var icon_size := Vector2(16, 16)
## Granted to the player while the item is worn or held.
@export var effects: Array[Effect] = []


## The item's own stats, which effects targeting it can modify.
func base_stats() -> Dictionary:
	return {}