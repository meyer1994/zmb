class_name Items
extends RefCounted

## Every item in the project, discovered by scanning the items/ and equipment/ folders once.
## Adding an item is just dropping a .tres in one of those folders — no code to touch
## beyond the item's own values. Identity is the resource path, so renames just move it.

static var _all: Array[Item] = []


static func all() -> Array[Item]:
	if _all.is_empty():
		_all = _scan_folder("res://items") + _scan_folder("res://equipment")
		_all.sort_custom(func(a: Item, b: Item) -> bool: return a.resource_path < b.resource_path)
	return _all


## The item whose file is named `name` (case-sensitive), e.g. Items.by_name("Pistol").
static func by_name(name: String) -> Item:
	for item in all():
		if item.resource_path.get_file().get_basename() == name:
			return item
	return null


static func _scan_folder(folder: String) -> Array[Item]:
	var found: Array[Item] = []
	var dir := DirAccess.open(folder)
	if dir == null:
		return found
	for file in dir.get_files():
		if file.get_extension() != "tres":
			continue
		var resource := load(folder.path_join(file))
		if resource is Item:
			found.append(resource)
	return found