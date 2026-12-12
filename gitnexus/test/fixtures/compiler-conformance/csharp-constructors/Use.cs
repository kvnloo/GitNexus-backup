using static Shop.Shelf;
namespace Shop;
public partial class Stamp { }
class Orders {
    Ticket Id() => new Ticket(5);
    Ticket Code() => new Ticket("ship");
    Ticket Amount() => new Ticket((decimal)1.25d);
    Stamp Positional() => new Stamp(1);
    Stamp Named() => new Stamp(id: 2);
}
