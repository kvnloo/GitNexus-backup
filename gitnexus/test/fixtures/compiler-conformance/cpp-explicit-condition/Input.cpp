struct Allowed { explicit(false) operator int() const { return 3; } };
struct Explicit { explicit(true) operator int() const { return 1; } };
struct Zero { explicit(0) operator int() const { return 2; } };
int selectNumber(int) { return 1; }
int selectNumber(...) { return 2; }
int implicitConversion() { return selectNumber(Allowed{}); }
int explicitConversion() { return selectNumber(Explicit{}); }
int zeroConversion() { return selectNumber(Zero{}); }
