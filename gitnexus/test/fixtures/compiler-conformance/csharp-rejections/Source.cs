partial class Stamp { public Stamp(int value) { } }
partial class Stamp { }
class Caller {
    public string Read(string value) => "short";
    public string Read(System.Exception value) => "unsigned";
    Stamp Bad() => new Stamp("invalid");
    Stamp WrongName() => new Stamp(other: 42);
    string Ambiguous(Caller x) => x.Read(null);
}
