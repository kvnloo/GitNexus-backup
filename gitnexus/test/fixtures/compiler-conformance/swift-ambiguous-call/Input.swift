struct Store { func mark(_ i: Int?) -> Int { 1 }; func mark(_ x: String?) -> Int { 2 } }
func bad(_ xs: [Store]) -> Int { xs[0].mark(nil) }
