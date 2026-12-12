using System.Collections;
public class Item {}
public static class Visits {
    public static int Visit(this Item[] values) => 1;
    public static int Visit(this int[] values) => 2;
    public static int Collect(this ICollection values) => 3;
}
class Caller {
    int SelectItems(Item[] a) => a.Visit();
    int SelectNumbers(int[] a) => a.Visit();
    int Matrix(int[,] values) => values.Collect();
    int Vector(string[] values) => values.Collect();
}
