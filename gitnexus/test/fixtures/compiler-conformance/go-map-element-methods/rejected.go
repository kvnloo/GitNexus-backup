package addresses

func inaccessiblePointer(m map[string]V) { m["k"].Pointer() }
