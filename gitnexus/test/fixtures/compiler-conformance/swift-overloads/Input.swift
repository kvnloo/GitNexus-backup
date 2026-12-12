struct Cache {
    func load() -> Int { 1 }
    func load(_ x: Int) -> Int { x }
}
func run(_ cache: Cache) -> Int {
    /* 🦉 */ cache.load() + cache.load(2) + cache.load()
}
